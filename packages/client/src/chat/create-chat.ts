import {
  isTransportError,
  type Client,
  type ClientElicitationHandle,
  type ClientSessionExecutionHandle,
  type ContentBlock,
  type SendResult,
  type SessionHandle,
  type SessionStatus,
  type SessionStatusFrame,
  type StreamEvent,
  type TimelineEntry,
  type Unsubscribe,
} from "@agentick/spec";
import { generateId, isEqual, omitUndefined } from "@agentick/utils";
import type { ClientToolCallHandle, ConfirmPolicy, Tool } from "@agentick/tool-executor/client";

import { reveal, type HistoryWindow } from "./history-window.js";
import { openExecutionsOf, toChatMessages } from "./messages.js";
import { createRunFold, type RunFold } from "./run-fold.js";
import type {
  Chat,
  ChatError,
  ChatHistory,
  ChatMessage,
  ChatOptions,
  ChatSendInput,
  ChatState,
  ChatStatus,
  ChatTurn,
  NotifySchedule,
  PendingMessage,
} from "./types.js";

/** One notification per microtask. */
export const microtask: NotifySchedule = (flush) => {
  let booked = true;
  queueMicrotask(() => {
    if (booked) flush();
  });
  return () => {
    booked = false;
  };
};

/** `requestAnimationFrame`, and `microtask` where there is no frame (SSR, workers). */
export const animationFrame: NotifySchedule = (flush) => {
  const frames = globalThis as {
    requestAnimationFrame?: (callback: () => void) => number;
    cancelAnimationFrame?: (handle: number) => void;
  };
  if (frames.requestAnimationFrame === undefined) return microtask(flush);
  const frame = frames.requestAnimationFrame(() => flush());
  return () => frames.cancelAnimationFrame?.(frame);
};

type ChatSource = SessionHandle | Client;

const DEFAULT_PAGE_SIZE = 20;
const ENTRIES_READ_PER_MESSAGE = 4;

const isClient = (source: ChatSource): source is Client =>
  typeof (source as Client).whenReady === "function";

interface LocalTurn {
  readonly clientId: string;
  readonly runOrder: number;
  readonly controller: AbortController;
  executionId: string | undefined;
  fold: RunFold | undefined;
  sawEvent: boolean;
  settled: boolean;
}

interface Resolved {
  readonly client: Client | undefined;
  readonly session: SessionHandle;
}

const stores = new WeakMap<object, Map<string, { chat: Chat; refs: number }>>();

/**
 * The chat store for one session: committed timeline, live runs, optimistic sends and
 * the session's asks folded into one snapshot. One store per `(source, sessionId)`,
 * reference-counted by `release()`.
 */
export function createChat(
  source: ChatSource | PromiseLike<ChatSource>,
  options: ChatOptions = {},
): Chat {
  const sessionId =
    options.sessionId ?? (isSessionHandle(source) ? source.id : `session:${generateId()}`);
  const bySession = stores.get(source) ?? new Map<string, { chat: Chat; refs: number }>();
  stores.set(source, bySession);
  const shared = bySession.get(sessionId);
  if (shared !== undefined) {
    shared.refs += 1;
    return shared.chat;
  }
  const entry = { chat: undefined as unknown as Chat, refs: 1 };
  entry.chat = buildChat(source, sessionId, options, () => {
    entry.refs -= 1;
    if (entry.refs > 0) return false;
    bySession.delete(sessionId);
    return true;
  });
  bySession.set(sessionId, entry);
  return entry.chat;
}

function isSessionHandle(source: unknown): source is SessionHandle {
  return (
    typeof source === "object" &&
    source !== null &&
    typeof (source as SessionHandle).send === "function" &&
    typeof (source as Client).whenReady !== "function"
  );
}

function buildChat(
  source: ChatSource | PromiseLike<ChatSource>,
  sessionId: string,
  options: ChatOptions,
  releaseReference: () => boolean,
): Chat {
  const schedule = options.schedule ?? microtask;
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const listeners = new Set<() => void>();
  const turns = new Set<LocalTurn>();
  const folds = new Map<string, RunFold>();
  const pending = new Map<string, PendingMessage>();
  const toolSets = new Set<readonly Tool[]>();
  let order = 0;
  let resolved: Resolved | undefined;
  let error: ChatError | undefined;
  let loadingOlder = false;
  let shown: HistoryWindow = { floor: undefined, more: pageSize };
  let firstPage: "pending" | "failed" | "placed" = "pending";
  let readLogHead = false;
  let anchor: string | undefined;
  let paging: Promise<void> | undefined;
  let runningExecution: string | undefined;
  let cancelFlush: (() => void) | undefined;
  let teardown: (() => void) | undefined;
  let teardownTimer: ReturnType<typeof setTimeout> | undefined;
  let tools: Promise<Unsubscribe | undefined> = Promise.resolve(undefined);
  let openDeclaration: Unsubscribe | undefined;

  const resolution = Promise.resolve(source).then((value): Resolved => {
    if (!isClient(value)) return { client: undefined, session: value };
    const session =
      options.app === undefined
        ? value.session(sessionId)
        : value.app(options.app).session(sessionId);
    return { client: value, session };
  });
  const sessionPromise = resolution.then((value) => value.session);
  void resolution.then(
    (value) => {
      resolved = value;
      if (listeners.size > 0) start();
      invalidate();
    },
    (cause: unknown) => {
      error = chatError("connection", cause);
      invalidate();
    },
  );

  const ensureOpen = (): void => {
    if (openDeclaration !== undefined || resolved?.client === undefined) return;
    if (options.app === undefined) return;
    const app = resolved.client.app(options.app);
    openDeclaration = resolved.client.declarations.declare(`chat:open:${sessionId}`, async () => {
      await app.createSession({ sessionId });
    });
  };

  const start = (): void => {
    if (teardown !== undefined || resolved === undefined) return;
    const { client, session } = resolved;
    ensureOpen();
    const offs: Unsubscribe[] = [
      session.timeline.subscribe(invalidate),
      session.status.subscribe(invalidate),
      session.status.onChange((frame: SessionStatusFrame) => {
        runningExecution =
          frame.status === "running" || frame.status === "input_required"
            ? frame.executionId
            : undefined;
      }),
      session.elicitations.subscribe(invalidate),
      session.clientToolCalls.subscribe(invalidate),
    ];
    if (client !== undefined) offs.push(client.onReadinessChange(invalidate));
    teardown = () => {
      for (const off of offs) off();
    };
  };

  const stopSubscriptions = (): void => {
    teardown?.();
    teardown = undefined;
  };

  let state: ChatState = {
    sessionId,
    messages: [],
    streaming: undefined,
    status: "connecting",
    error: undefined,
    asks: [],
    openExecutions: new Set(),
    history: { status: "idle", done: false, loadingOlder: false, anchor: undefined },
  };

  function invalidate(): void {
    if (cancelFlush !== undefined) return;
    cancelFlush = schedule(flush);
  }

  function flush(): void {
    cancelFlush = undefined;
    const next = build();
    if (next === state) return;
    state = next;
    for (const listener of [...listeners]) listener();
  }

  function build(): ChatState {
    const session = resolved?.session;
    const entries: readonly TimelineEntry[] =
      teardown === undefined ? [] : session!.timeline.list();
    const bounded = new Set<string>();
    const committedClientIds = new Set<string>();
    for (const entry of entries) {
      if (entry.kind === "boundary") bounded.add(entry.boundary.executionId);
      else if (typeof entry.message.metadata?.["clientId"] === "string") {
        committedClientIds.add(entry.message.metadata["clientId"]);
      }
    }
    for (const clientId of committedClientIds) pending.delete(clientId);
    for (const [executionId, fold] of folds) {
      if (fold.settled && bounded.has(executionId)) folds.delete(executionId);
    }
    if (
      error?.kind === "turn" &&
      error.executionId !== undefined &&
      bounded.has(error.executionId)
    ) {
      error = undefined;
    }

    const asks: readonly ClientElicitationHandle[] =
      teardown === undefined ? [] : session!.elicitations.list();
    const all = compose(entries, asks);
    const logHead = teardown !== undefined && atLogHead(session!);
    const { start } = reveal(all, shown, logHead);
    const messages = reuse(state.messages, start === 0 ? all : all.slice(start));
    const openExecutions = new Set(openExecutionsOf(entries));
    for (const [executionId, fold] of folds) if (!fold.settled) openExecutions.add(executionId);

    const hydration = teardown === undefined ? "idle" : session!.timeline.hydration.status;
    if (hydration === "live" && firstPage === "pending" && paging === undefined) {
      queueMicrotask(() => void loadOlder());
    }
    const next: ChatState = {
      sessionId,
      messages,
      streaming: [...messages].reverse().find((message) => message.status === "streaming"),
      status: statusOf(teardown === undefined ? undefined : session!.status.get(), all),
      error,
      asks,
      openExecutions,
      history: {
        status: historyStatus(hydration),
        done: logHead && start === 0,
        loadingOlder,
        anchor,
      },
    };
    return sameState(next, state) ? state : next;
  }

  function compose(
    entries: readonly TimelineEntry[],
    asks: readonly ClientElicitationHandle[],
  ): readonly ChatMessage[] {
    const handled = new Set([...toolSets].flatMap((set) => set.map((tool) => tool.name)));
    const unansweredCalls: readonly ClientToolCallHandle[] =
      teardown === undefined
        ? []
        : resolved!.session.clientToolCalls.list().filter((call) => !handled.has(call.name));
    return toChatMessages(
      entries,
      {
        runs: [...folds.values()].map((fold) => fold.snapshot()),
        pending: [...pending.values()],
        asks,
        unansweredCalls,
      },
      { include: options.include },
    );
  }

  const atLogHead = (session: SessionHandle): boolean => readLogHead || session.timeline.done;

  function historyStatus(hydration: ChatHistory["status"]): ChatHistory["status"] {
    if (hydration !== "live") return hydration;
    if (firstPage === "placed") return "live";
    return firstPage === "failed" ? "failed" : "loading";
  }

  function statusOf(
    sessionStatus: SessionStatus | undefined,
    messages: readonly ChatMessage[],
  ): ChatStatus {
    if (resolved === undefined) return "connecting";
    if (resolved.client !== undefined && resolved.client.readiness !== "ready") return "connecting";
    if (error !== undefined && (error.kind === "turn" || error.kind === "connection"))
      return "error";
    if (sessionStatus === "input_required") return "awaiting-input";
    for (const turn of turns) {
      if (!turn.settled && !hasPart(turn, messages)) return "submitted";
    }
    if (sessionStatus === "running") return "streaming";
    for (const fold of folds.values()) if (!fold.settled) return "streaming";
    return "ready";
  }

  const bindFold = (turn: LocalTurn, executionId: string): RunFold => {
    let fold = folds.get(executionId);
    if (fold === undefined) {
      fold = createRunFold({ sessionId, order: turn.runOrder });
      folds.set(executionId, fold);
    }
    turn.executionId = executionId;
    turn.fold = fold;
    return fold;
  };

  const consume = async (turn: LocalTurn, handle: ClientSessionExecutionHandle): Promise<void> => {
    const early: StreamEvent[] = [];
    for await (const event of handle.events()) {
      turn.sawEvent = true;
      if (turn.fold === undefined) {
        if (event.type === "progress") {
          early.push(event);
          continue;
        }
        const fold = bindFold(turn, event.executionId);
        for (const held of early.splice(0)) fold.apply(held);
      }
      if (turn.fold?.apply(event) === true) invalidate();
    }
  };

  const send = (input: string | ChatSendInput): ChatTurn => {
    const request = typeof input === "string" ? { content: input } : input;
    const content: readonly ContentBlock[] =
      typeof request.content === "string"
        ? [{ type: "text", text: request.content }]
        : request.content;
    const clientId = `c_${generateId()}`;
    const controller = new AbortController();
    const turn: LocalTurn = {
      clientId,
      runOrder: (order += 2),
      controller,
      executionId: undefined,
      fold: undefined,
      sawEvent: false,
      settled: false,
    };
    pending.set(clientId, {
      clientId,
      content,
      metadata: request.metadata,
      order: turn.runOrder - 1,
      dropped: false,
    });
    turns.add(turn);
    error = undefined;
    invalidate();

    const result = run(turn, request, content);
    result.catch(() => undefined);
    return {
      clientId,
      get executionId() {
        return turn.executionId;
      },
      result,
      stop: async () => {
        controller.abort();
        await result.catch(() => undefined);
      },
    };
  };

  async function run(
    turn: LocalTurn,
    request: ChatSendInput,
    content: readonly ContentBlock[],
  ): Promise<SendResult> {
    const signal = request.signal
      ? AbortSignal.any([request.signal, turn.controller.signal])
      : turn.controller.signal;
    let drained: Promise<void> | undefined;
    try {
      const { client, session } = await resolution;
      if (client !== undefined) await abortable(client.whenReady(), signal);
      ensureOpen();
      await tools;
      signal.throwIfAborted();
      const handle = session.send({
        messages: [
          {
            role: "user",
            content,
            metadata: { ...request.metadata, clientId: turn.clientId },
          },
        ],
        onBusy: request.onBusy ?? options.onBusy,
        ...omitUndefined({
          props: request.props,
          maxTicks: request.maxTicks,
          fanIn: request.fanIn ?? options.fanIn,
        }),
        signal,
      });
      drained = consume(turn, handle).catch(() => undefined);
      const outcome = await handle.result;
      await drained;
      settleTurn(turn, undefined, false);
      return outcome;
    } catch (cause) {
      if (drained !== undefined) await Promise.race([drained, nextMacrotask()]);
      classifyFailure(turn, cause, turn.sawEvent, request);
      throw cause;
    } finally {
      turns.delete(turn);
      invalidate();
    }
  }

  function settleTurn(turn: LocalTurn, end: Parameters<RunFold["settle"]>[0], detached: boolean) {
    turn.settled = true;
    turn.fold?.settle(end, detached);
  }

  function classifyFailure(
    turn: LocalTurn,
    cause: unknown,
    sawEvent: boolean,
    request: ChatSendInput,
  ): void {
    const aborted = turn.controller.signal.aborted || request.signal?.aborted === true;
    const kind = isTransportError(cause) ? cause.kind : undefined;
    if (aborted || kind === "cancelled") {
      settleTurn(turn, { outcome: "aborted", stopReason: undefined, cause: undefined }, false);
      markDropped(turn.clientId);
      return;
    }
    if (kind === "connection" || kind === "closed") {
      settleTurn(turn, undefined, true);
      return;
    }
    if (!sawEvent) {
      const withdrawn = pending.get(turn.clientId);
      pending.delete(turn.clientId);
      turn.settled = true;
      error = {
        ...chatError("refused", cause),
        draft:
          withdrawn === undefined
            ? undefined
            : { content: withdrawn.content, metadata: withdrawn.metadata },
      };
      return;
    }
    settleTurn(turn, undefined, false);
    markDropped(turn.clientId);
    error = { ...chatError("turn", cause), executionId: turn.executionId };
  }

  function markDropped(clientId: string): void {
    const message = pending.get(clientId);
    if (message !== undefined) pending.set(clientId, { ...message, dropped: true });
  }

  const stop = async (): Promise<void> => {
    const covered = new Set<string>();
    for (const turn of turns) {
      if (turn.settled) continue;
      if (turn.executionId !== undefined) covered.add(turn.executionId);
      turn.controller.abort();
    }
    const execution = runningExecution;
    if (resolved !== undefined && execution !== undefined && !covered.has(execution)) {
      await resolved.session.abort("stopped", { executionId: execution });
    }
  };

  const loadOlder = (limit?: number): Promise<void> => {
    paging ??= readHistory(firstPage === "placed" ? (limit ?? pageSize) : undefined).finally(() => {
      paging = undefined;
    });
    return paging;
  };

  /** Reads entry pages until `more` messages (the first page when absent) are revealed or the log starts. */
  async function readHistory(more: number | undefined): Promise<void> {
    const { session } = await resolution;
    const messagesNow = () =>
      compose(session.timeline.list(), teardown === undefined ? [] : session.elicitations.list());
    if (more !== undefined) {
      shown = { floor: shown.floor, more };
      anchor = state.messages[0]?.key;
      loadingOlder = true;
    } else {
      firstPage = "pending";
    }
    if (error?.kind === "history") error = undefined;
    invalidate();
    let failed = false;
    try {
      for (;;) {
        const { needed } = reveal(messagesNow(), shown, atLogHead(session));
        if (needed === 0) break;
        const read = await session.timeline.loadOlder(needed * ENTRIES_READ_PER_MESSAGE);
        if (read.done) readLogHead = true;
        if (read.entries.length === 0) break;
      }
    } catch (cause) {
      failed = true;
      error = chatError("history", cause);
    } finally {
      if (more !== undefined || !failed) {
        const messages = messagesNow();
        const { start } = reveal(messages, shown, atLogHead(session));
        shown = { floor: messages[start]?.key ?? null, more: 0 };
      }
      if (more === undefined) firstPage = failed ? "failed" : "placed";
      loadingOlder = false;
      invalidate();
    }
  }

  const publishTools = (): void => {
    const union = [...toolSets].flat();
    tools = tools.then(async (previous) => {
      const { session } = await resolution;
      ensureOpen();
      const next = union.length === 0 ? undefined : await session.clientToolCalls.use(union);
      previous?.();
      return next;
    });
    tools.catch(() => undefined);
    invalidate();
  };

  const useTools = (set: readonly Tool[]): Unsubscribe => {
    const entry = [...set];
    toolSets.add(entry);
    publishTools();
    return () => {
      if (toolSets.delete(entry)) publishTools();
    };
  };

  const confirm = (policy: ConfirmPolicy): Unsubscribe => {
    let off: Unsubscribe | undefined;
    let released = false;
    void sessionPromise.then((session) => {
      if (!released) off = session.clientToolCalls.confirm(policy);
    });
    return () => {
      released = true;
      off?.();
    };
  };

  const release = (): void => {
    if (!releaseReference()) return;
    clearTimeout(teardownTimer);
    stopSubscriptions();
    cancelFlush?.();
    openDeclaration?.();
    toolSets.clear();
    publishTools();
    listeners.clear();
  };

  return {
    sessionId,
    session: sessionPromise,
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      clearTimeout(teardownTimer);
      teardownTimer = undefined;
      start();
      invalidate();
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        teardownTimer = setTimeout(() => {
          if (listeners.size === 0) stopSubscriptions();
        }, 0);
      };
    },
    send,
    stop,
    loadOlder,
    clearError() {
      error = undefined;
      invalidate();
    },
    useTools,
    confirm,
    release,
  };
}

function hasPart(turn: LocalTurn, messages: readonly ChatMessage[]): boolean {
  const executionId =
    turn.executionId ?? messages.find((message) => message.clientId === turn.clientId)?.executionId;
  return messages.some(
    (message) =>
      message.role === "assistant" &&
      message.executionId === executionId &&
      executionId !== undefined &&
      message.parts.length > 0,
  );
}

/** Unchanged messages keep their identity; an unchanged list keeps its own. */
function reuse(
  previous: readonly ChatMessage[],
  next: readonly ChatMessage[],
): readonly ChatMessage[] {
  const byKey = new Map(previous.map((message) => [message.key, message]));
  let same = previous.length === next.length;
  const merged = next.map((message, index) => {
    const prior = byKey.get(message.key);
    const kept = prior !== undefined && isEqual(prior, message) ? prior : message;
    if (kept !== previous[index]) same = false;
    return kept;
  });
  return same ? previous : merged;
}

function sameState(a: ChatState, b: ChatState): boolean {
  return (
    a.messages === b.messages &&
    a.streaming === b.streaming &&
    a.status === b.status &&
    a.error === b.error &&
    a.asks.length === b.asks.length &&
    a.asks.every((ask, index) => ask === b.asks[index]) &&
    a.openExecutions.size === b.openExecutions.size &&
    [...a.openExecutions].every((id) => b.openExecutions.has(id)) &&
    isEqual(a.history, b.history)
  );
}

const nextMacrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function chatError(kind: ChatError["kind"], cause: unknown): ChatError {
  return { kind, message: messageOf(cause), executionId: undefined, draft: undefined, cause };
}

function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (isTransportError(cause)) {
    return cause.kind === "rpc" ? cause.error.message : cause.message;
  }
  return String(cause);
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
