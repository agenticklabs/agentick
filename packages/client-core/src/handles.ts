/**
 * Resource handles — typed views of gateway / app / session served by
 * a `ClientProtocol`.
 *
 * Handles are thin proxies: they forward method calls to
 * `client.request(method, params)` and `client.transport.subscribe(...)`,
 * with type-narrowed surfaces.
 */

import type {
  AppHandle,
  AppModelInfoResult,
  SessionModelInfoResult,
  ChannelsClientHandle,
  ChannelView,
  ChannelViewConfig,
  ClientBranchInput,
  ClientProtocol,
  ClientSessionExecutionHandle,
  ClientSendInput,
  ClientTransport,
  ContentBlock,
  CreateSessionInput,
  EventQuery,
  ProgressEventPayload,
  ProgressFrame,
  GatewayHandle,
  PrincipalHandle,
  GatewayListAppsResult,
  HandleSubscriptions,
  SendInput,
  SendMessageInput,
  SessionEntry,
  SessionFilter,
  SessionFromInput,
  SessionHandle,
  SessionHandleBase,
  SessionPageRequest,
  StreamEvent,
  StreamPipeToOptions,
  SubscriptionScope,
  SubscriptionStream,
  WireMethod,
} from "@agentick/spec";
import type { Cursor } from "@agentick/spec";
import { AgentickError, isProgressEventName, registerAgentickError } from "@agentick/spec";
import {
  generateId,
  omitUndefined,
  pipeAsyncIterableTo,
  readableFromAsyncIterable,
} from "@agentick/utils";
import { onLog as onLogFn, onProgress as onProgressFn } from "./signals.js";
import { channelView as channelViewFn } from "./channel-view.js";
import { sessionStatusView, type SessionStatusView } from "./session-status-view.js";
import { sessionChannels } from "./session-channels.js";
import {
  applySessionHandleExtensions,
  knownSessionHandleExtensionImports,
  SessionSubHandleNotRegistered,
  type SessionSubHandleTeardown,
} from "./session-handle-extensions.js";
import { makeWireNamespace } from "./wire-namespace.js";

interface InternalClient {
  readonly id: string;
  request: ClientProtocol["request"];
  /** Present on a real client; absent on bare test doubles, where
   *  per-handle `use` degrades to an inert no-op. */
  use?: ClientProtocol["use"];
  readonly transport: ClientProtocol["transport"];
}

/**
 * Build the {@link HandleSubscriptions} surface pre-scoped to `scope` —
 * each method bakes the handle's scope into the corresponding free
 * function, so callers write `handle.onLog(cb)` instead of
 * `onLog(client, scope, cb)`. Shared by all three make*Handle factories.
 */
function scopedSubscriptions(
  client: InternalClient,
  scope: SubscriptionScope,
): HandleSubscriptions {
  function channelView<T, F>(channel: string, config: ChannelViewConfig<T, F>): ChannelView<T>;
  function channelView<T = unknown>(channel: string): ChannelView<T | undefined>;
  function channelView(
    channel: string,
    config?: ChannelViewConfig<unknown, unknown>,
  ): ChannelView<unknown> {
    return config === undefined
      ? channelViewFn(client, scope, channel)
      : channelViewFn(client, scope, channel, config);
  }
  return {
    onLog: (handler, opts) => onLogFn(client, scope, handler, opts),
    onProgress: (handler, opts) => onProgressFn(client, scope, handler, opts),
    channelView,
  };
}

export function makeGatewayHandle(client: InternalClient): GatewayHandle {
  return {
    ...scopedSubscriptions(client, { kind: "gateway" }),
    async listApps(): Promise<GatewayListAppsResult> {
      return client.request("gateway/list_apps", {});
    },
    async getApp(id) {
      return client.request("gateway/get_app", { appId: id });
    },
    async destroySession(sessionId, opts) {
      releaseSessionHandle(client, sessionId);
      return client.request("gateway/destroy_session", {
        sessionId,
        reason: opts?.reason,
      });
    },
    async listSessions(filter, page) {
      return client.request("gateway/list_sessions", {
        filter,
        cursor: page?.cursor,
        limit: page?.limit,
      });
    },
    events<T = unknown>(query?: EventQuery<T>, fromCursor?: Cursor): SubscriptionStream<T> {
      return client.transport.subscribe(
        { kind: "gateway" },
        query,
        fromCursor,
      ) as SubscriptionStream<T>;
    },
    app(id: string): AppHandle {
      return makeAppHandle(client, id);
    },
  };
}

export function makePrincipalHandle(client: InternalClient, principal?: string): PrincipalHandle {
  const scope: SubscriptionScope =
    principal === undefined ? { kind: "principal" } : { kind: "principal", id: principal };
  return {
    ...scopedSubscriptions(client, scope),
    id: principal,
    events<T = unknown>(query?: EventQuery<T>, fromCursor?: Cursor): SubscriptionStream<T> {
      return client.transport.subscribe(scope, query, fromCursor) as SubscriptionStream<T>;
    },
  };
}

export function makeAppHandle(client: InternalClient, appId: string): AppHandle {
  return {
    ...scopedSubscriptions(client, { kind: "app", id: appId }),
    id: appId,
    async createSession<P = unknown>(input?: CreateSessionInput<P>) {
      return client.request("app/create_session", {
        appId,
        sessionId: input?.sessionId,
        metadata: input?.metadata,
        eager: input?.eager,
        // ADR 100 — the branch bag rides the ONE create door. The gateway
        // admits it only when the caller's principal owns `from.sessionId`.
        from: input?.from,
      });
    },
    async getSession(sessionId): Promise<SessionEntry> {
      return client.request("app/get_session", { appId, sessionId }) as Promise<SessionEntry>;
    },
    modelInfo(provider: string, modelId: string) {
      return client.request("app/model_info", {
        appId,
        provider,
        modelId,
      }) as Promise<AppModelInfoResult>;
    },
    async listSessions(filter?: SessionFilter, page?: SessionPageRequest) {
      return client.request("app/list_sessions", {
        appId,
        filter,
        cursor: page?.cursor,
        limit: page?.limit,
      });
    },
    // Hand-written like every other `app/*` verb on this handle. The wire-row
    // DERIVATION (`makeWireNamespace`) synthesizes namespace methods for the
    // SESSION handle only — an app-namespace verb takes `appId` from the handle
    // rather than a `sessionId` from the caller, which is not a shape that
    // derivation covers. Extending it to the app namespace is a separate change
    // to the derivation, not a rider on this verb.
    async destroySession(sessionId, opts) {
      releaseSessionHandle(client, sessionId);
      return client.request("app/destroy_session", {
        appId,
        sessionId,
        reason: opts?.reason,
      });
    },
    async runOnce<P = unknown>(input: SendInput<P>) {
      return client.request("app/run_once", {
        appId,
        messages: input.messages as readonly SendMessageInput[] | undefined,
        props: input.props,
        metadata: input.metadata,
        maxTicks: input.maxTicks,
        stream: input.stream,
      });
    },
    async close() {
      await client.request("app/close", { appId });
    },
    events(query, fromCursor) {
      return client.transport.subscribe({ kind: "app", id: appId }, query, fromCursor);
    },
    session(sessionId: string): SessionHandle {
      return makeSessionHandle(client, sessionId, appId);
    },
  };
}

/**
 * The body the three conversation-branching verbs share: mint the new id, fire
 * the create carrying the `from` bag, hand back the new session's handle.
 *
 * No `appId` — a branch lives in its source's app, so the gateway resolves it
 * from the source record. The bag carries no `seq` and no `internal`: both are
 * server-resolved, and an absent `entryId` means the source's tip.
 *
 * Resolves once the create is acknowledged: until then the new session has no
 * command surface, and a handle returned early would answer `method not found`
 * to its first verb — every adopter was polling for the moment this promise
 * now names.
 */
async function branchFrom(
  client: InternalClient,
  sourceSessionId: string,
  input: ClientBranchInput & { readonly anchored: boolean },
): Promise<SessionHandle> {
  const sessionId = input.sessionId ?? `session:${generateId()}`;
  const from: SessionFromInput = {
    sessionId: sourceSessionId,
    inherited: input.inherited ?? true,
    anchored: input.anchored,
    ...(input.entryId !== undefined ? { entryId: input.entryId } : {}),
  };
  await client.request("app/create_session", {
    sessionId,
    from,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  });
  return makeSessionHandle(client, sessionId);
}

/**
 * The open session handles per client, keyed by session id, each with the
 * teardown for what it opened. A handle owns subscriptions — the tool-call fold,
 * the status view, every registered sub-handle — so handing out a second one for the
 * same session opens a second copy of each, and whichever half of the app holds
 * the other instance never sees the frames.
 *
 * Every way a session ENDS evicts: `end()` here, and `destroySession` from the
 * app or gateway door via {@link releaseSessionHandle}. A handle left in this map
 * after its session is gone would be handed to the next caller asking for that
 * id, holding subscriptions to a session the server has already forgotten.
 */
interface OpenSessionHandle {
  readonly handle: SessionHandle;
  readonly release: () => readonly unknown[];
  appId: string | undefined;
}

const openSessionHandles = new WeakMap<InternalClient, Map<string, OpenSessionHandle>>();

/** One session id is one conversation in one app: a handle bound to an app refuses another. */
export class SessionAppMismatch extends AgentickError {
  readonly _tag = "SessionAppMismatch" as const;
  readonly sessionId: string;
  readonly boundAppId: string;
  readonly requestedAppId: string;
  constructor(args: {
    readonly sessionId: string;
    readonly boundAppId: string;
    readonly requestedAppId: string;
  }) {
    super(
      `session ${args.sessionId} is bound to app ${args.boundAppId}; it cannot be addressed through app ${args.requestedAppId}`,
    );
    this.sessionId = args.sessionId;
    this.boundAppId = args.boundAppId;
    this.requestedAppId = args.requestedAppId;
  }
}
registerAgentickError("SessionAppMismatch", SessionAppMismatch);

/**
 * Release the client-side handle for a session that ended from a door other than
 * `session.end()` — `app.destroySession` / `gateway.destroySession`. Closes
 * what the handle opened WITHOUT sending `session/end`: the session is already
 * being destroyed, and a second verb chasing it is a race, not a cleanup.
 */
function releaseSessionHandle(client: InternalClient, sessionId: string): void {
  const entry = openSessionHandles.get(client)?.get(sessionId);
  if (entry === undefined) return;
  openSessionHandles.get(client)!.delete(sessionId);
  entry.release();
}

export function makeSessionHandle(
  client: InternalClient,
  sessionId: string,
  appId?: string,
): SessionHandle {
  const open = openSessionHandles.get(client) ?? new Map<string, OpenSessionHandle>();
  openSessionHandles.set(client, open);
  const memoized = open.get(sessionId);
  if (memoized !== undefined) {
    if (appId !== undefined && memoized.appId !== undefined && memoized.appId !== appId) {
      throw new SessionAppMismatch({
        sessionId,
        boundAppId: memoized.appId,
        requestedAppId: appId,
      });
    }
    memoized.appId ??= appId;
    return memoized.handle;
  }
  const entry: { appId: string | undefined } = { appId };
  // Assigned right below the literal, once the sub-handle getters are installed;
  // `close()` reaches it through the closure rather than through `this`.
  let closeSubHandles: SessionSubHandleTeardown;
  // Declared BEFORE the handle literal because the `status` getter builds
  // against it. See the comment at `applySessionHandleExtensions` below for why
  // sub-handle factories get this view of the client rather than the raw one.
  const handleClient = withMiddlewareTransport(client);
  let statusView: SessionStatusView | undefined;
  let channels: ReturnType<typeof sessionChannels> | undefined;
  /** Everything this handle opened, released together. Returns the failures. */
  const release = (): readonly unknown[] => {
    statusView?.close();
    channels?.close();
    return closeSubHandles();
  };
  // Typed against the hand-written BASE ({@link SessionHandleBase}) so the literal
  // is fully checked. The registered sub-handles (`session.knobs`, …) are attached
  // as getters below (ADR 87); the wire-DERIVED namespace methods
  // (`session.billing.approve`, …) are synthesized by the Proxy wrapper at return.
  // The full `SessionHandle` (base ∧ sub-handles ∧ wire namespaces) is reached by
  // CASTING the Proxy — never by widening.
  const handle: SessionHandleBase = {
    ...scopedSubscriptions(client, { kind: "session", id: sessionId }),
    id: sessionId,
    // Built on FIRST ACCESS, not at handle construction: `app.session(id)` is a
    // cheap addressing call and must not open a wire subscription per call.
    get status(): SessionStatusView {
      // The handle is memoized per session, so a view one holder closed must not
      // be handed to the next: a closed view ignores every frame.
      if (statusView === undefined || statusView.status === "closed") {
        statusView = sessionStatusView(handleClient, sessionId);
      }
      return statusView;
    },
    send<P = unknown>(input: ClientSendInput<P>): ClientSessionExecutionHandle {
      return createSessionExecutionHandle(client, sessionId, entry.appId, input);
    },
    get channels(): ChannelsClientHandle {
      return (channels ??= sessionChannels(handleClient, sessionId));
    },
    modelInfo() {
      return client.request("session/model_info", {
        sessionId,
      }) as Promise<SessionModelInfoResult>;
    },
    async dispatch(tool, input, opts): Promise<readonly ContentBlock[]> {
      const result = await client.request("session/dispatch", {
        sessionId,
        tool,
        input,
        ...(opts?.record !== undefined ? { record: opts.record } : {}),
      });
      return result.content;
    },
    reply(entryId: string): Promise<SessionHandle> {
      return branchFrom(client, sessionId, { entryId, anchored: true });
    },
    fork(entryId?: string): Promise<SessionHandle> {
      return branchFrom(client, sessionId, { entryId, anchored: false });
    },
    branch(input: ClientBranchInput): Promise<SessionHandle> {
      return branchFrom(client, sessionId, { ...input, anchored: input.anchored ?? false });
    },
    async abort(reason, opts) {
      // `cascade` rides the same verb — see `SessionAbortOptions`. Omitted when
      // not asked for, so the request body is byte-identical to the old one.
      await client.request("session/abort", {
        sessionId,
        reason,
        ...(opts?.cascade !== undefined ? { cascade: opts.cascade } : {}),
        ...(opts?.executionId !== undefined ? { executionId: opts.executionId } : {}),
      });
    },
    async dryRun() {
      return client.request("session/dry_run", { sessionId });
    },
    async compile(): Promise<unknown> {
      const result = await client.request("session/compile", { sessionId });
      return result.tree;
    },
    async project(): Promise<unknown> {
      const result = await client.request("session/project", { sessionId });
      return result.input;
    },
    async rebind(auth) {
      await client.request("session/rebind", { sessionId, auth });
    },
    /**
     * End the session AND release what this handle opened. Every BUILT
     * sub-handle (`session.knobs`, `session.timeline`, … — each one holding a
     * live wire subscription) is closed first, then the `session/end` RPC
     * goes out. Without the first half the server-side session ends while the
     * client keeps every channel subscription and live stream running.
     *
     * Best-effort and order-independent: a sub-handle whose `close()` throws
     * does NOT stop the others or suppress the RPC; the failures surface
     * together as an `AggregateError` once the session is closed. Sub-handles
     * that were never touched are never built — closing a session does not open
     * the subscriptions it is about to abandon. Idempotent, because the teardown
     * runs once and every sub-handle `close()` is itself idempotent.
     */
    async end() {
      open.delete(sessionId);
      const failures = release();
      await client.request("session/end", { sessionId });
      if (failures.length > 0) {
        throw new AggregateError(failures, "session.end(): sub-handle teardown failed");
      }
    },
    events(query?: EventQuery, fromCursor?: Cursor): SubscriptionStream {
      return client.transport.subscribe({ kind: "session", id: sessionId }, query, fromCursor);
    },
    treeEvents(query?: EventQuery, fromCursor?: Cursor): SubscriptionStream {
      return client.transport.subscribe({ kind: "session-tree", id: sessionId }, query, fromCursor);
    },
  };
  // ADR 87 — spread registered per-harness sub-handles (session.tasks, .knobs, …)
  // as lazy getters. Client-core stays agnostic; harness /client packages register.
  // The factories receive a client whose `transport.request` funnels through the
  // client MIDDLEWARE chain (B2 slice 4 §7), so a sub-handle's write verbs
  // (`knobs.set`, `elicitations.respond`, …) are covered by `client.use(...)`
  // WITHOUT each handle rewiring its transport — the derived-from-wire rule made
  // universal. `transport.subscribe`/`progress` pass through untouched (a fold's
  // input is a stream, not a call — it gets a frame tap, not middleware).
  closeSubHandles = applySessionHandleExtensions(handle, handleClient, sessionId);
  // B2 slice 4 — WIRE PROXY: wrap so an unregistered namespace access
  // (`session.billing`) synthesizes a namespace whose methods issue
  // `client.request("billing/<method>", { sessionId, ...params })`. Registered
  // sub-handles and base members are served from `handle` untouched; only
  // unknown namespaces fall through to synthesis. Cast to the mapped
  // `SessionHandle` — the runtime is a superset, the type is the guard.
  const wrapped = wrapSessionWireProxy(handle, client, sessionId);
  open.set(sessionId, {
    handle: wrapped,
    release,
    get appId() {
      return entry.appId;
    },
    set appId(value) {
      entry.appId = value;
    },
  });
  return wrapped;
}

/**
 * A view of the client whose `transport.request` funnels through the client's
 * middleware chain (`client.request`), while every other transport member
 * (`subscribe`, `progress`, `state`, …) and every other client member (`use`,
 * `request`, …) pass through untouched. Handed to registered sub-handle factories so
 * their write verbs pick up `client.use(...)` for free.
 */
function withMiddlewareTransport(client: InternalClient): ClientProtocol {
  const middlewareTransport = new Proxy(client.transport, {
    get(target, prop, receiver) {
      if (prop === "request") {
        return (method: WireMethod, params: unknown, signal?: AbortSignal) =>
          client.request(method, params as never, signal);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as ClientTransport;

  return new Proxy(client as unknown as ClientProtocol, {
    get(target, prop, receiver) {
      if (prop === "transport") return middlewareTransport;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/**
 * Wrap the base session handle so property access on an UNREGISTERED wire
 * namespace (`session.billing`) returns a synthesized namespace proxy. Base
 * members and registered sub-handle getters (already `in handle`) are served
 * untouched — a REGISTERED namespace reaches its leftover wire rows through its
 * own `wireFallthrough` wrapper one level down, installed by
 * `applySessionHandleExtensions`, not here; symbols and `then` never synthesize
 * (so the handle is not a
 * thenable and structured-clone / inspection don't trip the trap). Namespace
 * proxies are memoized so `session.billing === session.billing`.
 *
 * The one name that neither resolves nor synthesizes is a KNOWN sub-handle slot
 * whose harness `/client` subpath was never imported: synthesizing there would
 * hand back a proxy that answers `tools.list()` with a wire `method not found`
 * from a server that is fine — the classic wrong-door degradation. That case
 * throws {@link SessionSubHandleNotRegistered}, naming the import to add.
 * Only `get` is affected: `"tools" in session`, `Object.keys(session)` and
 * util.inspect route through `has`/`ownKeys`/own-property reads, so probes and
 * debugger inspection report absence rather than throwing.
 */
function wrapSessionWireProxy(
  base: SessionHandleBase,
  client: InternalClient,
  sessionId: string,
): SessionHandle {
  const nsCache = new Map<string, unknown>();
  const proxy = new Proxy(base as object, {
    get(target, prop, receiver) {
      if (typeof prop !== "string") return Reflect.get(target, prop, receiver);
      if (prop in target) return Reflect.get(target, prop, receiver); // registered slots + base
      if (prop === "then") return undefined; // never a thenable
      // Known slot, no registration → a forgotten harness `/client` import.
      const importSpecifier = knownSessionHandleExtensionImports()[prop];
      if (importSpecifier !== undefined) {
        throw new SessionSubHandleNotRegistered({ slot: prop, importSpecifier });
      }
      let ns = nsCache.get(prop);
      if (ns === undefined) {
        ns = makeWireNamespace(client, sessionId, prop);
        nsCache.set(prop, ns);
      }
      return ns;
    },
  });
  // The runtime Proxy is a structural superset of every session-scoped wire
  // namespace; the mapped `SessionHandle` type is what constrains callers.
  return proxy as unknown as SessionHandle;
}

// ============================================================================
// ClientSessionExecutionHandle — RPC + progress stream stitched together
// ============================================================================

/**
 * Issues `session/send` with a progress token and drains the progress stream
 * into a per-handle buffer from the moment of the send, so `executionId` is
 * known from the first event whether or not anyone iterates, and every
 * `events()` call is an independent iterator over the same run.
 */
function createSessionExecutionHandle<P>(
  client: InternalClient,
  sessionId: string,
  appId: string | undefined,
  input: ClientSendInput<P>,
): ClientSessionExecutionHandle {
  const progressToken = `p-${client.id}-${nextProgressToken()}`;
  const progressStream = client.transport.progress(progressToken);
  const cancel = new AbortController();
  const signal =
    input.signal === undefined ? cancel.signal : AbortSignal.any([input.signal, cancel.signal]);

  let status: ClientSessionExecutionHandle["status"] = "running";
  let executionId = "";
  const run = recordRun(progressStream, (event) => {
    if (executionId === "" && event.type !== "progress" && typeof event.executionId === "string") {
      executionId = event.executionId;
    }
  });

  const resultPromise = client
    .request(
      "session/send",
      {
        sessionId,
        ...(appId !== undefined ? { appId } : {}),
        messages: input.messages as readonly SendMessageInput[] | undefined,
        props: input.props,
        metadata: input.metadata,
        maxTicks: input.maxTicks,
        stream: input.stream,
        onBusy: input.onBusy,
        telemetry: input.telemetry,
        responseFormat: input.responseFormat,
        ...(input.fanIn !== undefined ? { fanIn: input.fanIn } : {}),
        _meta: { progressToken },
      },
      signal,
    )
    .then((res) => {
      executionId = res.executionId;
      status = "completed";
      return res.result;
    })
    .catch((err) => {
      if (status === "running") status = "error";
      throw err;
    });

  return {
    get executionId() {
      return executionId;
    },
    get status() {
      return status;
    },
    result: resultPromise,
    async abort() {
      status = "aborted";
      cancel.abort();
    },
    events: run.events,
    readable(): ReadableStream<StreamEvent> {
      return readableFromAsyncIterable(this.events());
    },
    pipeTo(destination: WritableStream<StreamEvent>, options?: StreamPipeToOptions): Promise<void> {
      return pipeAsyncIterableTo(this.events(), destination, options);
    },
  };
}

/**
 * Drain a send's progress stream into a buffer and hand out replaying
 * iterators. The gateway multiplexes execution events
 * (`session:execution:event`) and ADR 64 progress signals onto one token; a
 * signal becomes the `type: "progress"` member of the union, attributed by its
 * envelope's scope.
 */
function recordRun(
  stream: AsyncIterable<ProgressFrame>,
  onEvent: (event: StreamEvent) => void,
): { events(): AsyncGenerator<StreamEvent> } {
  const buffer: StreamEvent[] = [];
  let ended = false;
  let failure: { readonly error: unknown } | undefined;
  let wake: (() => void) | undefined;
  let arrived = new Promise<void>((resolve) => (wake = resolve));
  const signalArrival = (): void => {
    const current = wake;
    arrived = new Promise<void>((resolve) => (wake = resolve));
    current?.();
  };

  void (async () => {
    try {
      for await (const frame of stream) {
        const event = toStreamEvent(frame);
        onEvent(event);
        buffer.push(event);
        signalArrival();
      }
    } catch (error) {
      failure = { error };
    } finally {
      ended = true;
      signalArrival();
    }
  })();

  return {
    async *events(): AsyncGenerator<StreamEvent> {
      let index = 0;
      while (true) {
        if (index < buffer.length) {
          yield buffer[index++]!;
          continue;
        }
        if (ended) {
          if (failure !== undefined) throw failure.error;
          return;
        }
        await arrived;
      }
    },
  };
}

function toStreamEvent(frame: ProgressFrame): StreamEvent {
  const envelope = frame.envelope;
  if (!isProgressEventName(envelope.name)) return envelope.payload as StreamEvent;
  const payload = envelope.payload as ProgressEventPayload;
  return {
    type: "progress",
    token: payload.token,
    progress: payload.progress,
    ...omitUndefined({
      total: payload.total,
      message: payload.message,
      sessionId: envelope.scope.sessionId,
      executionId: envelope.scope.executionId,
    }),
  };
}

let progressTokenCounter = 0;
function nextProgressToken(): number {
  return ++progressTokenCounter;
}
