import {
  foldCost,
  type ClientElicitationHandle,
  type CostRollup,
  type MessageTimelineEntry,
  type TimelineEntry,
  type TurnBoundaryEntry,
} from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";
import { toolConfirmation, type ClientToolCallHandle } from "@agentick/tool-executor/client";

import { blockToPart, textOf } from "./parts.js";
import {
  announce,
  blankCall,
  isInternalBlock,
  TERMINAL_STATES,
  toResult,
} from "./tool-call-part.js";
import type {
  ChatMessage,
  ChatOptions,
  ChatOverlay,
  ChatPart,
  ChatRun,
  PendingMessage,
  RunEnd,
  RunSnapshot,
  ToolApproval,
  ToolCallPart,
  TurnTick,
} from "./types.js";

/** Hides `role: "tool"` (folded into calls), `role: "system"` and `visibility: "log"` entries. */
export function defaultInclude(entry: MessageTimelineEntry): boolean {
  return (
    entry.visibility !== "log" && entry.message.role !== "tool" && entry.message.role !== "system"
  );
}

const metaString = (entry: MessageTimelineEntry, key: string): string | undefined => {
  const value = entry.message.metadata?.[key];
  return typeof value === "string" ? value : undefined;
};

const executionOf = (entry: TimelineEntry): string | undefined =>
  entry.kind === "boundary" ? entry.boundary.executionId : metaString(entry, "executionId");

const tickOf = (entry: MessageTimelineEntry): number | undefined => {
  const value = entry.message.metadata?.tickIndex;
  return typeof value === "number" ? value : undefined;
};

/** Executions with entries on the timeline and no boundary yet. */
export function openExecutionsOf(entries: readonly TimelineEntry[]): ReadonlySet<string> {
  const open = new Set<string>();
  const closed = new Set<string>();
  for (const entry of entries) {
    const execution = executionOf(entry);
    if (execution === undefined) continue;
    if (entry.kind === "boundary") closed.add(execution);
    else open.add(execution);
  }
  for (const execution of closed) open.delete(execution);
  return open;
}

export function boundaryEnd(entry: TurnBoundaryEntry): RunEnd {
  const { outcome, stopCause, stopReason } = entry.boundary;
  const status = stopCause?.kind === "failed" ? stopCause.error["status"] : undefined;
  return {
    outcome,
    stopReason,
    cause:
      stopCause?.kind === "failed"
        ? {
            message: stopCause.error.message,
            tag: stopCause.error._tag,
            status: typeof status === "number" ? status : undefined,
          }
        : stopCause?.kind === "vetoed" || stopCause?.kind === "halted"
          ? { message: stopCause.reason, tag: undefined, status: undefined }
          : undefined,
  };
}

interface CommittedCalls {
  readonly calls: Map<string, ToolCallPart>;
  readonly internal: Set<string>;
}

/** Every call the committed log describes; a result in a later entry settles its call. */
function committedCalls(entries: readonly TimelineEntry[]): CommittedCalls {
  const calls = new Map<string, ToolCallPart>();
  const internal = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "message") continue;
    for (const block of entry.message.content) {
      if (block == null) continue;
      if (block.type === "tool_use") {
        const prior = calls.get(block.toolUseId) ?? blankCall(block.toolUseId, block.name);
        calls.set(block.toolUseId, announce(prior, block.name, block.input));
        if (isInternalBlock(block)) internal.add(block.toolUseId);
      } else if (block.type === "tool_result") {
        const isError = block.isError === true;
        const prior = calls.get(block.toolUseId) ?? blankCall(block.toolUseId, block.name);
        calls.set(block.toolUseId, {
          ...prior,
          state: isError ? "failed" : "succeeded",
          result: toResult(block.content, isError),
        });
        if (entry.visibility === "internal") internal.add(block.toolUseId);
      }
    }
  }
  return { calls, internal };
}

/** A committed call merged with what the live run knows about it (R1). */
function mergeCall(
  committed: ToolCallPart,
  live: ToolCallPart | undefined,
  bounded: boolean,
): ToolCallPart {
  const settledHere = committed.result !== undefined;
  const liveTerminal = live !== undefined && TERMINAL_STATES.has(live.state);
  const state = settledHere
    ? liveTerminal
      ? live.state
      : committed.state
    : (live?.state ?? (bounded ? "aborted" : "pending"));
  if (live === undefined) return { ...committed, state };
  return {
    ...live,
    input: committed.input,
    narration: committed.narration ?? live.narration,
    label: live.label ?? committed.label,
    result: committed.result ?? live.result,
    inputText: undefined,
    state: bounded && !TERMINAL_STATES.has(state) ? "aborted" : state,
  };
}

interface Decorations {
  readonly asks: ReadonlyMap<string, ClientElicitationHandle>;
  readonly unanswered: ReadonlyMap<string, ClientToolCallHandle>;
}

const approvals = new WeakMap<ClientElicitationHandle, ToolApproval>();
const responders = new WeakMap<ClientToolCallHandle, ToolCallPart["respond"]>();

function approvalFor(ask: ClientElicitationHandle): ToolApproval {
  let approval = approvals.get(ask);
  if (approval === undefined) {
    const request = toolConfirmation(ask);
    approval = {
      message: request?.message,
      arguments: request?.arguments,
      preview: request?.preview,
      approve: (reply) => ask.accept({ ...reply, approved: true }),
      deny: (reason) => ask.decline(reason),
    };
    approvals.set(ask, approval);
  }
  return approval;
}

function respondFor(call: ClientToolCallHandle): ToolCallPart["respond"] {
  let respond = responders.get(call);
  if (respond === undefined) {
    respond = (result) => call.respond(result);
    responders.set(call, respond);
  }
  return respond;
}

function decorate(part: ToolCallPart, decorations: Decorations): ToolCallPart {
  const ask = decorations.asks.get(part.callId);
  const unanswered = decorations.unanswered.get(part.callId);
  if (ask === undefined && unanswered === undefined) return part;
  const awaiting =
    ask !== undefined && (part.state === "pending" || part.state === "input-streaming");
  return {
    ...part,
    ...(awaiting ? { state: "awaiting-approval" as const } : {}),
    ...(ask !== undefined ? { approval: approvalFor(ask) } : {}),
    ...(unanswered !== undefined ? { respond: respondFor(unanswered) } : {}),
  };
}

function decorationsOf(overlay: ChatOverlay | undefined): Decorations {
  const asks = new Map<string, ClientElicitationHandle>();
  for (const ask of overlay?.asks ?? []) {
    const toolUseId = toolConfirmation(ask)?.toolUseId;
    if (toolUseId !== undefined) asks.set(toolUseId, ask);
  }
  const unanswered = new Map<string, ClientToolCallHandle>();
  for (const call of overlay?.unansweredCalls ?? []) unanswered.set(call.toolCallId, call);
  return { asks, unanswered };
}

/** A message under construction: an assistant run accumulates entries and stream ticks. */
interface Draft {
  key: string;
  role: string;
  status: ChatMessage["status"];
  parts: ChatPart[];
  executionId: string | undefined;
  clientId: string | undefined;
  entries: MessageTimelineEntry[];
  ts: number | undefined;
  run?: {
    ticks: TurnTick[];
    streamed: boolean;
    end: RunEnd | undefined;
    cost: CostRollup | undefined;
  };
}

function finish(
  draft: Draft,
  live: RunSnapshot | undefined,
  decorations: Decorations,
): ChatMessage {
  const parts = draft.parts.map((part) =>
    part.type === "tool-call" ? decorate(part, decorations) : part,
  );
  const run: ChatRun | undefined =
    draft.run === undefined
      ? undefined
      : {
          ticks: draft.run.ticks,
          toolCalls: runCalls(parts, live, decorations),
          children: live?.children ?? [],
          cost:
            draft.run.cost ??
            draft.run.ticks.reduce<CostRollup | undefined>(
              (total, tick) => foldCost(total, tick.cost),
              undefined,
            ),
          end: draft.run.end,
        };
  const streaming = draft.run !== undefined && draft.run.streamed && draft.run.end === undefined;
  return {
    key: draft.key,
    role: draft.role,
    status: streaming ? "streaming" : draft.status,
    parts,
    text: textOf(parts),
    executionId: draft.executionId,
    clientId: draft.clientId,
    entries: draft.entries,
    ts: draft.ts,
    run,
  };
}

/** The run's calls: those in its parts, then host dispatches that have no `tool_use` block. */
function runCalls(
  parts: readonly ChatPart[],
  live: RunSnapshot | undefined,
  decorations: Decorations,
): ToolCallPart[] {
  const calls = parts.filter((part): part is ToolCallPart => part.type === "tool-call");
  if (live === undefined) return calls;
  const seen = new Set(calls.map((call) => call.callId));
  const dispatched = live.toolCalls.filter(
    (call) => call.via === "dispatch" && !seen.has(call.callId),
  );
  return [...calls, ...dispatched.map((call) => decorate(call, decorations))];
}

const committedTick = (entry: MessageTimelineEntry, index: number): TurnTick => {
  const metadata = entry.message.metadata;
  return {
    index,
    settled: true,
    ...omitUndefined({ usage: metadata?.usage, cost: metadata?.cost, model: metadata?.model }),
  };
};

/**
 * The conversation as messages: committed entries in timeline order, each live run's
 * uncommitted ticks after its execution's last committed entry, and the local region
 * (pending sends, runs with nothing committed yet) last, by local insertion order.
 */
export function toChatMessages(
  entries: readonly TimelineEntry[],
  overlay?: ChatOverlay,
  options?: Pick<ChatOptions, "include">,
): readonly ChatMessage[] {
  const include = options?.include ?? defaultInclude;
  const decorations = decorationsOf(overlay);
  const { calls, internal } = committedCalls(entries);
  const live = new Map<string, RunSnapshot>();
  for (const run of overlay?.runs ?? []) {
    if (run.executionId !== undefined) live.set(run.executionId, run);
  }
  const bounded = new Map<string, TurnBoundaryEntry>();
  const committedTicks = new Map<string, Set<number>>();
  const answered = new Set<string>();
  const committedClientIds = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "boundary") {
      bounded.set(entry.boundary.executionId, entry);
      continue;
    }
    const clientId = metaString(entry, "clientId");
    if (clientId !== undefined && entry.message.role === "user") committedClientIds.add(clientId);
    const execution = executionOf(entry);
    const tick = tickOf(entry);
    if (execution !== undefined && entry.message.role === "assistant") answered.add(execution);
    if (execution !== undefined && tick !== undefined && entry.message.role === "assistant") {
      const ticks = committedTicks.get(execution) ?? new Set();
      ticks.add(tick);
      committedTicks.set(execution, ticks);
    }
  }

  const drafts: Draft[] = [];
  /** The last draft each execution touched, and whether it is that execution's open run. */
  const lastOf = new Map<string, { draft: Draft; isRun: boolean }>();
  const lastRunOf = new Map<string, Draft>();
  const seenKeys = new Set<string>();
  let run: Draft | undefined;

  const callPart = (callId: string, execution: string | undefined): ToolCallPart | undefined => {
    if (internal.has(callId)) return undefined;
    const committed = calls.get(callId);
    if (committed === undefined) return undefined;
    const liveCall =
      execution === undefined
        ? undefined
        : live.get(execution)?.toolCalls.find((call) => call.callId === callId);
    return mergeCall(committed, liveCall, execution === undefined || bounded.has(execution));
  };

  const push = (draft: Draft): void => {
    drafts.push(draft);
    seenKeys.add(draft.key);
    if (draft.executionId !== undefined) {
      lastOf.set(draft.executionId, { draft, isRun: draft.run !== undefined });
    }
  };

  const message = (entry: MessageTimelineEntry, key: string, clientId?: string): Draft => ({
    key,
    role: entry.message.role,
    status: "committed",
    parts: entry.message.content
      .filter((block) => block != null && block.type !== "tool_result")
      .map(blockToPart),
    executionId: executionOf(entry),
    clientId,
    entries: [entry],
    ts: entry.message.ts,
  });

  for (const entry of entries) {
    if (entry.kind === "boundary") {
      run = undefined;
      const { executionId } = entry.boundary;
      const closed = lastRunOf.get(executionId)?.run;
      if (closed !== undefined) {
        closed.end = boundaryEnd(entry);
        closed.cost = entry.boundary.cost;
      } else if (!answered.has(executionId) && entry.boundary.internal !== true) {
        push({
          key: `${executionId}#0`,
          role: "assistant",
          status: "committed",
          parts: [],
          executionId,
          clientId: undefined,
          entries: [],
          ts: undefined,
          run: { ticks: [], streamed: false, end: boundaryEnd(entry), cost: entry.boundary.cost },
        });
      }
      continue;
    }
    if (!include(entry)) continue;
    const { role } = entry.message;
    const execution = executionOf(entry);

    if (role === "assistant") {
      const tick = tickOf(entry);
      if (run === undefined || execution === undefined || run.executionId !== execution) {
        run = {
          key:
            execution === undefined ? entry.message.id : `${execution}#${tick ?? entry.message.id}`,
          role: "assistant",
          status: "committed",
          parts: [],
          executionId: execution,
          clientId: undefined,
          entries: [],
          ts: entry.message.ts,
          run: { ticks: [], streamed: false, end: undefined, cost: undefined },
        };
        push(run);
      }
      run.entries.push(entry);
      if (tick !== undefined) run.run!.ticks.push(committedTick(entry, tick));
      for (const block of entry.message.content) {
        if (block == null || block.type === "tool_result") continue;
        if (block.type === "tool_use") {
          const part = callPart(block.toolUseId, execution);
          if (part !== undefined) run.parts.push(part);
          continue;
        }
        run.parts.push(blockToPart(block));
      }
      if (execution !== undefined) {
        lastOf.set(execution, { draft: run, isRun: true });
        lastRunOf.set(execution, run);
      }
      continue;
    }

    run = undefined;
    const clientId = role === "user" ? metaString(entry, "clientId") : undefined;
    const key = clientId ?? entry.message.id;
    if (seenKeys.has(key)) continue;
    push(message(entry, key, clientId));
  }

  const local: Draft[] = [];
  const liveOrder = new Map<Draft, number>();
  for (const snapshot of live.values()) {
    const execution = snapshot.executionId!;
    if (bounded.has(execution)) continue;
    const committed = committedTicks.get(execution);
    const streamTicks = [...snapshot.tickParts].filter(([tick]) => committed?.has(tick) !== true);
    const last = lastOf.get(execution);
    const records = snapshot.ticks.filter((tick) => committed?.has(tick.index) !== true);
    if (streamTicks.length === 0 && (committed !== undefined || snapshot.end === undefined)) {
      continue;
    }
    const parts = streamTicks.flatMap(([, tickParts]) => tickParts);
    if (last?.isRun === true && last.draft.run !== undefined) {
      last.draft.parts.push(...parts);
      last.draft.run.ticks.push(...records);
      last.draft.run.streamed = true;
      last.draft.run.end = snapshot.end;
      continue;
    }
    const draft: Draft = {
      key: `${execution}#${streamTicks[0]?.[0] ?? 0}`,
      role: "assistant",
      status: "committed",
      parts,
      executionId: execution,
      clientId: undefined,
      entries: [],
      ts: undefined,
      run: { ticks: records, streamed: parts.length > 0, end: snapshot.end, cost: undefined },
    };
    if (last === undefined) {
      local.push(draft);
      liveOrder.set(draft, snapshot.order);
    } else {
      drafts.splice(drafts.indexOf(last.draft) + 1, 0, draft);
    }
  }

  for (const pending of overlay?.pending ?? []) {
    if (committedClientIds.has(pending.clientId)) continue;
    const draft = pendingDraft(pending);
    local.push(draft);
    liveOrder.set(draft, pending.order);
  }
  local.sort((a, b) => liveOrder.get(a)! - liveOrder.get(b)!);

  const all = [...drafts, ...local];
  const owners = new Map<string, Draft>();
  for (const draft of all) {
    if (draft.run !== undefined && draft.executionId !== undefined) {
      owners.set(draft.executionId, draft);
    }
  }
  return all.map((draft) =>
    finish(
      draft,
      draft.executionId !== undefined && owners.get(draft.executionId) === draft
        ? live.get(draft.executionId)
        : undefined,
      decorations,
    ),
  );
}

function pendingDraft(pending: PendingMessage): Draft {
  return {
    key: pending.clientId,
    role: "user",
    status: pending.dropped ? "dropped" : "pending",
    parts: pending.content.map(blockToPart),
    executionId: undefined,
    clientId: pending.clientId,
    entries: [],
    ts: undefined,
  };
}
