# Client & React UI inventory (agentick v2, branch feat/v2)

**Headline:** the client surface is real but thin for React developers. `@agentick/client-react` exports two hooks, `useHandle` and `useView`, and nothing like `useChat`. The minimum chat UI connected to an agent is about 116 lines, compared with roughly 30 for the Vercel AI SDK.

`packages/devtools`, `example/react` and `example/express` do not exist on v2. They are untracked leftover `dist/` and `node_modules` directories with no source; `git ls-files` returns nothing for them.

**Method.** I read source and tests; I ran no code. Every code example below typechecks under strict tsc in a scratch project outside the repo, symlinked to the workspace packages. A positive control confirmed the check bites: a deliberate type error and a missing export (`useChat`) both failed. Typechecking does not prove runtime behaviour.

---

## A) Inventory

Status legend: **SHIPPED** = implemented + tested + exported; **PARTIAL** = works, with caveats named; **ASPIRATIONAL** = documented or proposed but not real.

### A1. `createClient` + transport + `connect()`

- **What it does:** builds a wire client over a pluggable transport. `@agentick/client` is the bundle that pre-registers every built-in session slot.
- **Evidence:** `packages/client-core/src/client.ts:180-192` (it does not auto-connect); `packages/client/src/index.ts:84-92` (the bundle adds the `telemetry` option).
- **Tests:** `client/src/__tests__/bundle.spec.ts`, `transport-in-process/src/__tests__/smoke.spec.ts`, `client-core/src/__tests__/capabilities.spec.ts`.
- **Status:** SHIPPED.

```ts
import { createClient } from "@agentick/client";
import { http } from "@agentick/transport-http/client";
const client = await createClient({ transport: http({ url: "/api/agentick" }) });
await client.connect();
await client.whenReady(); // resolves once the handshake has succeeded
```

### A2. Client transports

- **What they do:**
  - `http({ url, headers?, fetch? })` from `@agentick/transport-http/client`
  - `websocket({ url })` from `@agentick/transport-websocket/client`
  - `inProcessTransport({ gateway })` from `@agentick/transport-in-process`
- **Evidence:** `transport-http/src/client/transport.ts:28-43`. The CSRF handshake is automatic on `connect()`.
- **Tests:** `transport-http/src/__tests__/transport-conformance.spec.ts`, `smoke.spec.ts`, `security.spec.ts`.
- **Status:** SHIPPED, with one caveat. HTTP `headers` are "Snapshotted at construction" (`transport.ts:39-42`), so a rotating bearer token needs a wrapped `fetch`.

### A3. Hosting the agent inside a fetch-native framework (Next.js / Hono)

- **What it does:** `fetchServerTransport` from `@agentick/transport-http/fetch` returns `{ transport, handler: (req: Request) => Promise<Response> }`.
- **Evidence:** `transport-http/src/server/fetch-handler.ts:97,111-144`.
- **Tests:** `transport-http/src/__tests__/embedded-fetch-handler.spec.ts`. It uses "a minimal shape of the fetch-native frameworks" (line 351).
- **Status:** PARTIAL:
  - No test or example runs inside real Next.js.
  - Hot reload in dev and multi-instance serverless are unaddressed. Session state (the SSE `GET` stream and `Mcp-Session-Id`) lives in process memory.
  - The handler fails closed without an `identity` callback.
- **Example:** see section C.

### A4. `session.send()` and the run handle

- **What it does:** starts a turn. The run handle has `events()`, `.result`, `abort()`, `readable()` and `pipeTo()`, and streams `StreamEvent`s (`content-delta`, `tool-dispatch-*`, `progress`, …).
- **Evidence:** `client-core/src/handles.ts:298-300` and `487-622`.
- **Tests:**
  - Spy transport: `client-core/src/__tests__/execution-handle-streaming.spec.ts`, `execution-handle-id.spec.ts`.
  - Real gateway: `transport-in-process/src/__tests__/progress-completion-e2e.spec.ts`, `session-send-e2e.spec.ts`.
- **Status:** PARTIAL:
  - Many `SendInput` fields compile but are silently dropped on the wire (L3).
  - `run.abort()` aborts the whole session, not this run (`handles.ts:540`).
  - `executionId` is `""` until someone iterates `events()` (`handles.ts:598-607`, `TODO(execution-id-at-send)`).

```ts
const run = session.send({ messages: [{ role: "user", content: "hi" }] });
for await (const ev of run.events()) if (ev.type === "content-delta") console.log(ev.delta);
const { response, usage, stopReason } = await run.result;
```

### A5. `useHandle(handle)` — the only generic React hook

- **What it does:** `useSyncExternalStore(handle.subscribe, handle.list, handle.list)` for any `ClientHandle & Enumerable`.
- **Evidence:** `client-react/src/use-handle.ts:56-58`.
- **Tests:** `client-react/src/__tests__/use-handle.spec.tsx`; `integration-with-handle.spec.tsx` (the real `tasksHandle` over a spy transport).
- **Status:** SHIPPED.

```tsx
import { useHandle } from "@agentick/client-react";
const entries = useHandle(session.timeline); // readonly TimelineEntry[]
const knobs = useHandle(session.knobs);
const asks = useHandle(session.elicitations);
```

### A6. `useView(handle, opts, deps)`

- **What it does:** mints a filtered projection over `session.timeline` and closes it on unmount.
- **Evidence:** `client-react/src/use-view.ts:50-63`.
- **Tests:** `client-react/src/__tests__/use-view.spec.tsx`.
- **Status:** SHIPPED, with two caveats:
  - Only one handle (`timeline`) has `.view`.
  - The package README admits a StrictMode listener leak.

```tsx
const modelOnly = useView(session.timeline, { filter: (e) => e.visibility === "model" });
```

### A7. `session.timeline` — the conversation as a live fold

- **What it does:** a live window over committed timeline entries, plus scroll-back over the grant-gated `timeline/history` command. Verbs include `loadOlder`, `history`, `seed` and `append`.
- **Evidence:**
  - Slot registration: `timeline/src/client/register.ts`.
  - The window: `timeline/src/client/timeline-view.ts:116-186`. It tails from "now" with no replay (line 66), so history appears only after you call `loadOlder()`.
  - `loadOlder`: `timeline/src/client/timeline-handle.ts:214`.
- **Tests:** `timeline/src/client/__tests__/timeline-handle.spec.ts`, `timeline-view.spec.ts`; `transport-in-process/src/__tests__/timeline-live-tail-e2e.spec.ts`, `timeline-history-e2e.spec.ts`.
- **Status:** PARTIAL:
  - It holds committed entries only; streaming tokens are not in it.
  - Nothing dedups a `loadOlder` page against the live tail.
  - Reconciling an optimistic `append` via `metadata.clientId` is claimed (`timeline-view.ts:29-32`) but has no test.
  - `history` and `loadOlder` are denied to any authenticated principal under the default authorizer (L6).

```ts
const { done } = await session.timeline.loadOlder(50);
session.timeline.subscribe(() => render(session.timeline.list()));
```

### A8. `session.status` — whether the session is running, idle, or waiting on a human

- **What it does:** a live view of `SessionStatus`. Frame one is the current status, so a reload renders correctly.
- **Evidence:** `spec/src/client/handles.ts:260-288`; `client-core/src/session-status-view.ts`.
- **Tests:** `client-core/src/__tests__/session-status-view.spec.ts`; `transport-in-process/src/__tests__/session-status-e2e.spec.ts`.
- **Status:** SHIPPED. It is a `ChannelView`, not a `ClientHandle`, so `useHandle(session.status)` is a type error (verified; L8).

```tsx
const status = useSyncExternalStore(session.status.subscribe, session.status.get);
```

### A9. `session.elicitations` + `toolConfirmation()` — human in the loop

- **What it does:** pending asks from the server, including tool confirmations. Each has `accept`, `decline` and `cancel`.
- **Evidence:** `spec/src/client/elicitation.ts:96-105`; `elicitation/src/client/elicitations.ts`; `tool-executor/src/client/confirm.ts:119-135`.
- **Tests:** `elicitation/src/client/__tests__/elicitations-handle.spec.ts` and its `.conformance.spec.ts`; `transport-in-process/src/__tests__/elicitation-e2e.spec.ts`; `tool-executor/src/__tests__/client-tool-confirm.spec.ts`.
- **Status:** SHIPPED.

```ts
import { toolConfirmation } from "@agentick/tool-executor/client";
for (const ask of session.elicitations.list()) {
  const req = toolConfirmation(ask); // { toolName, arguments, message, preview } | undefined
  if (req) void ask.accept({ approved: true });
}
```

### A10. `session.clientToolCalls.confirm(policy)`

- **What it does:** applies a blanket or predicate policy to every tool-confirmation ask.
- **Evidence:** `tool-executor/src/client/confirm.ts:62`.
- **Tests:** `client-tool-confirm.spec.ts`.
- **Status:** SHIPPED.

```ts
const stop = session.clientToolCalls.confirm((req) => req.toolName !== "delete_repo");
```

### A11. Browser-executed tools (`createTool` + `session.clientToolCalls.use`)

- **What it does:** declares tools that run in the browser. The server-side model calls them and the result is relayed back. This is the equivalent of AI SDK's `onToolCall` / `addToolResult`, and it is more structured.
- **Evidence:** `tool-executor/src/client/create-tool.ts:76-94`; `client-tool-calls.ts:155-206`; `use-client-tools.ts`.
- **Tests:** `tool-executor/src/__tests__/client-tool-router.spec.ts`, `client-tool-calls.conformance.spec.ts`; `transport-in-process/src/__tests__/client-tools-e2e.spec.ts`.
- **Status:** SHIPPED.

```ts
import { createTool } from "@agentick/tool-executor/client";
import { z } from "zod";
const openTab = createTool({
  name: "open_tab",
  description: "Open a URL",
  inputSchema: z.object({ url: z.string() }),
  handler: ({ url }) => {
    window.open(url);
    return [{ type: "text", text: `opened ${url}` }];
  },
});
const stop = await session.clientToolCalls.use([openTab]);
```

### A12. `session.knobs` and `session.tasks` (both live)

- **What they do:** read and set model-visible knobs; watch and cancel background tasks.
- **Evidence:** `knobs/src/client/knobs-handle.ts:59-66`; `tasks/src/client/tasks-handle.ts:56`.
- **Tests:** `knobs/src/client/__tests__/*` and `tasks/src/client/__tests__/*` (each includes a conformance spec); `transport-in-process/src/__tests__/tasks-cancel-e2e.spec.ts`, `client-handles-e2e.spec.ts`.
- **Status:** SHIPPED. `knobs/set` runs on the dynamic lane, so it is subject to L6.

```ts
await session.knobs.set("temperature", 0.7);
await session.tasks.cancel("task-1");
```

### A13. Polled slots: `tools`, `gates`, `skills`, `prompts`, `resources`, `state`

- **What they do:** list items and expose verbs over RPC.
- **Evidence:** the table in `client/README.md`; `client-core/src/polled-view.ts`.
- **Tests:** each package's `src/client/__tests__/*`; `transport-in-process/src/__tests__/gates-e2e.spec.ts`, `resources-e2e.spec.ts`, `tools-e2e.spec.ts`.
- **Status:** PARTIAL. These slots are not live: a change made by another client or by the server needs `refresh()` (`client/README.md`, "Roadmap & known gaps").

### A14. Thread list: `listSessions` + `relation()` + the gateway status stream

- **Evidence:** `client-core/src/handles.ts:109-116` (gateway) and `155-163` (app).
- **Tests:** `transport-in-process/src/__tests__/session-status-e2e.spec.ts`, `wire-reads-e2e.spec.ts`.
- **Status:** SHIPPED.

```ts
import { relation } from "@agentick/client";
import { sessionStatusEventQuery } from "@agentick/spec";
const page = await client
  .gateway()
  .listSessions({ internal: false, anchored: false }, { limit: 20 });
for (const row of page.sessions) console.log(relation(row), row.status);
const live = client.gateway().events(sessionStatusEventQuery());
```

### A15. Create-or-resume a session

- **Evidence:** `handles.ts:124-134`.
- **Tests:** `transport-in-process/src/__tests__/session-resume-e2e.spec.ts`.
- **Status:** SHIPPED.

```ts
const { sessionId, status } = await client.app("chat").createSession({ sessionId: "demo" });
```

### A16. Branching: `fork`, `reply`, `branch`

- **Evidence:** `handles.ts:311-322` and `191-230`.
- **Tests:** `client-core/src/__tests__/session-branching.spec.ts` (spy-transport level). I found no wire-level e2e test for the client verbs (low confidence that none exists).
- **Status:** SHIPPED.

```ts
const alt = await session.fork("entry-42");
const thread = await session.reply("entry-42");
```

### A17. `session.modelInfo()` and `app.modelInfo()`

- **What they do:** return context window, pricing and capabilities, for a usage gauge or a model picker.
- **Evidence:** `handles.ts:302-306`.
- **Tests:** `transport-in-process/src/__tests__/model-info-e2e.spec.ts`.
- **Status:** SHIPPED.

```ts
const info = await session.modelInfo();
info?.info?.contextWindow;
```

### A18. `session.dryRun()`, `compile()`, `project()` (live prompt for a debug panel)

- **Evidence:** `handles.ts:333-343`.
- **Tests:** I found no client-specific test.
- **Status:** PARTIAL / unverified.

### A19. Custom channels (`session:channel:*`)

- **What it does:**
  - Server side: `session.channel(name).publish(payload)` on the `SessionHarness` (`session/src/harness.ts:2697-2717`), or `ctx.emit({ name: "session:channel:x", payload })` from a tool handler (`tool-executor/src/harness.ts:1083`).
  - Client side: `session.channelView(name, config?)` and `channelStream`.
- **Tests:**
  - Server publish: `session/src/__tests__/extended-surface.spec.ts:283`.
  - Raw-subscribe e2e: `transport-in-process/src/__tests__/subscription-principal-isolation.spec.ts`.
  - Client fold: `client-core/src/__tests__/channel-view.spec.ts` (spy transport only).
  - `ctx.emit`: **no test anywhere**.
- **Status:** PARTIAL. No test runs end to end from a tool's `ctx.emit` to a client `channelView`.

```ts
const board = session.channelView<{ items: string[] }>("board");
board.subscribe(() => render(board.get()));
```

### A20. Signals: `onLog`, `onProgress`, `progressView`, `send({ fanIn: true })`

- **Evidence:** `client-core/src/signals.ts`, `progress-view.ts`.
- **Tests:** `signals.spec.ts`, `progress-view.spec.ts`; `transport-in-process/src/__tests__/progress-signal-e2e.spec.ts`, `progress-fan-in-e2e.spec.ts`.
- **Status:** SHIPPED. `progressView` is a free function, not a client method (L11).

```ts
import { progressView } from "@agentick/client";
const bars = progressView(client, { kind: "session", id: sessionId });
const off = session.onLog((e) => console.log(e.level, e.data));
```

### A21. Middleware and hooks: `client.use`, `client.hook`, `session.knobs.use`

- **Evidence:** `client.ts` (`use` / `hook`).
- **Tests:** `client-core/src/__tests__/hooks.spec.ts`; `client/src/__tests__/wire-proxy-middleware-e2e.spec.ts`.
- **Status:** SHIPPED.

```ts
client.hook({ onBeforeSessionSend: (p) => ({ ...p, maxTicks: p.maxTicks ?? 8 }) });
```

### A22. Typed wire namespaces with no client code

- **What it does:** declare a `WireMethods` row with `declare module`, and `session.billing.approve(...)` becomes typed and callable.
- **Evidence:** `client-core/src/wire-namespace.ts`; `handles.ts:419-449`.
- **Tests:** `wire-namespace.spec.ts`, `wire-proxy-middleware-e2e.spec.ts`.
- **Status:** SHIPPED.

### A23. Connection lifecycle: `state`, `readiness`, `reconnect()`, handshake retry

- **Tests:** `reconnect.spec.ts`, `handshake-retry.spec.ts`, `capabilities.spec.ts`.
- **Status:** SHIPPED.

### A24. `session.abort(reason, { cascade })`, `session.dispatch(tool, input)`, `session.treeEvents()`

- **Tests:** `transport-in-process/src/__tests__/session-abort-e2e.spec.ts`, `cancellation-e2e.spec.ts`, `session-tree-subscription-e2e.spec.ts`, `tools-e2e.spec.ts`.
- **Status:** SHIPPED.

### A25. Typed errors across the wire (`e instanceof GateNotFound` holds on the client)

- **Evidence:** `client.ts` (`rehydrateWireError`).
- **Tests:** `wire-errors.spec.ts`; `transport-in-process/src/__tests__/typed-error-e2e.spec.ts`.
- **Status:** SHIPPED.

### A26. `@agentick/client-extensions`: `retry`, `telemetry`, `cache`, `offline`

- **Tests:** `client-extensions/src/*/__tests__/*.spec.ts`.
- **Status:** retry, telemetry and cache are SHIPPED. **`offline` is PARTIAL, and its README example is harmful:**
  - The README configures `offline({ methods: { "session/send": "queue" } })`.
  - A queued send resolves to the sentinel `{ enqueued: true } as never` (`offline/offline.ts:143-151`).
  - The file's header comment says "result delivered when replayed" (line 8), which the code does not do.
  - So `run.result` resolves `undefined` while typed as `SendResult`.

### A27. Browser safety of client entry points

- **Evidence:** `spec-conformance/src/__tests__/client-entry-browser-safety.spec.ts` checks that no `node:` builtin is reachable from any `/client` entry.
- **Status:** SHIPPED as a graph check only. `client-core/README.md` concedes "Cross-runtime is claimed, not tested": there is no browser runtime test.

### A28. DevTools

- **Status:** ASPIRATIONAL, and currently lost:
  - `packages/devtools` has no `package.json` and no `src/`, and is not in git. Only `dist/`, `ui/dist/` and `node_modules/` remain.
  - `docs/proposals/v2/V1-PARITY-TRACKER.md:695` marks it "LOST / [tracked]".
  - The website still lists `@agentick/devtools` (`website/.vitepress/config.mts:59,327`) and ships `website/docs/devtools.md`.

### A29. `example/react`, `example/express`, `example/v2`

- **Status:** do not exist. They are untracked leftover directories.
- The only tracked client examples are `example/v2-coding-agent/src/client.ts` (Node, in-process transport) and `timeline-client-example.ts`.

### A30. `@agentick/react` (`useChat`, `useStreamingText`, `AgentickProvider`, …) and `@agentick/express`

- **Status:** v1 only.
  - On master, `packages/react/src/hooks` had 12 hooks: `useChat`, `useClient`, `useConnection`, `useConnectionState`, `useContextInfo`, `useEvents`, `useLineEditor`, `useMessageSteering`, `useMessages`, `useSession`, `useStreamingText`, `useToolConfirmations`.
  - v2 ships none of them.
- `website/docs/client-server.md` still documents that v1 API. `website/index.md:322` still names `@agentick/express` and `@agentick/nestjs`.

---

## B) DX ledger (baseline: AI SDK `useChat`)

**Overall.** `useChat` returns `{ messages, input, handleSubmit, status, stop, error, reload, setMessages, addToolResult }` in one call. It merges streaming into `messages`, shows the user's message optimistically, and pairs with a one-file route handler on the server. Here you get:

- a live list of committed entries (`useHandle(session.timeline)`);
- a separate async iterator of stream events (`run.events()`);
- no hook that merges the two.

Everything else must be written by hand: provider, status, error state, optimistic append, history hydration, stop.

| #   | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Where                                                                                         | Severity                  | Proposed fix                                                                                                                                                                                                                                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| L1  | **No `useChat`, `useSend` or streaming hook.** The app merges `run.events()` deltas with `timeline` commits itself. Nothing documents the ordering between the progress stream and the timeline subscription, so live text can flicker or render twice. The code itself names the double-render risk (`handles.ts:590-597`). The README defers the hook: "No `useSend`… yours to write today."                                                                                                                                                                                                                 | `client-react/README.md` Roadmap; `docs/proposals/v2/client-handles.md:259` planned `useSend` | **high**                  | Ship `useChat(session)` returning `{ entries, streaming, status, error, send, stop }`. It folds `content-delta` per `executionId` and drops the overlay when the committed entry with the same `metadata.executionId` arrives. Usage: `const { entries, streaming, send, stop } = useChat(session);` |
| L2  | **History is empty on mount.** The timeline tails from "now" (`timeline-view.ts:66`), so every page must `await session.timeline.loadOlder(n)` before rendering. Nothing dedups the live tail against the history page.                                                                                                                                                                                                                                                                                                                                                                                        | `timeline-handle.ts:214`                                                                      | **high**                  | `useHandle(session.timeline, { initial: 50 })`, or have the handle hydrate itself (an initial `history` read, then a cursor handoff).                                                                                                                                                                |
| L3  | **The `send()` input type lies.** `ClientSendInput extends SendInput`, so `signal`, `output` (a live Zod schema), `timeoutMs`, `tools`, `allowedTools`, `toolConcurrency`, `internal` and `modelExecutor` all compile. `createSessionExecutionHandle` forwards none of them (`handles.ts:498-516`), and the wire params have no slot for them (`spec/src/wire/params.ts:357-380`). `send({ output: z.object(...) })` from React compiles and silently does nothing.                                                                                                                                            | `spec/src/client/handles.ts:205`                                                              | **high**                  | Make `ClientSendInput` = `Pick<SendInput, "messages" \| "props" \| "metadata" \| "maxTicks" \| "stream" \| "target" \| "onBusy" \| "telemetry" \| "responseFormat"> & { fanIn? }`. Implement `signal` on the client as `signal.addEventListener("abort", () => run.abort())`.                        |
| L4  | **`run.abort()` is session-wide.** It sends `session/abort { sessionId }` (`handles.ts:540`) rather than aborting this execution, so it can kill a different run.                                                                                                                                                                                                                                                                                                                                                                                                                                              | `handles.ts:538-542`                                                                          | med                       | Pass `executionId` once `TODO(execution-id-at-send)` lands. Until then, document that it aborts the whole session.                                                                                                                                                                                   |
| L5  | **`executionId` is `""` until someone iterates `events()`.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `handles.ts:598-607`                                                                          | med                       | Mint the id on the client at `send()`, as the in-code TODO already proposes.                                                                                                                                                                                                                         |
| L6  | **The Next.js path fails closed twice.** First, `fetchServerTransport` refuses every request without an `identity` callback (by design). Second, once `identity` returns a principal, the default `unconfiguredAuthorizer` denies every authenticated principal on the dynamic command lane (`gateway/src/harness.ts:208-214,732`). That lane covers `timeline/history` (so `loadOlder`), `knobs/set`, `skills/*` and `resources/*`. A developer following the README gets a working `send`, then a Forbidden error from `loadOlder`. Confidence that the verb list is complete: moderate.                     | `transport-http/README.md` "Embedded" section                                                 | **high**                  | Document `authorizer: permissiveAuthorizer()` or `staticAuthorizer(...)` right next to `fetchServerTransport`. Better: grant a session owner its own reads by default, since the same-principal target rule already scopes them.                                                                     |
| L7  | **No Next.js adapter, example or test.** You hand-write a `globalThis` singleton (dev hot reload would otherwise build several gateways), call `listen()` before `createApp`, and pass `reactCompiler()` explicitly to `gateway.createApp` (unlike `@agentick/app/react`'s `createApp`). You also export `GET`/`POST`/`DELETE` yourself. Serverless multi-instance deployments break the in-memory SSE and session state.                                                                                                                                                                                      | `transport-http/src/server/fetch-handler.ts`                                                  | **high**                  | Ship `@agentick/next` or a `/next` subpath: `export const { GET, POST, DELETE } = agentickRoute(() => ({ apps: [{ appId: "chat", root: <Agent/>, model }] }));`. Document that it needs the Node runtime and a single instance.                                                                      |
| L8  | **Two store shapes, one hook.** `ClientHandle` is `subscribe(() => void)` + `list()` + `get(id)`. `ChannelView` (`session.status`, `channelView`) is `subscribe((state) => void)` + `get()`. `useHandle(session.status)` is a type error (verified). `get` means "look up by id" on one and "current snapshot" on the other.                                                                                                                                                                                                                                                                                   | `spec/src/client/channel.ts:61-75` vs `client-core/src/handle-contract.ts:67-109`             | **high**                  | Add `useValue(view)` = `useSyncExternalStore(view.subscribe, view.get)`, or conform `ChannelView` to the handle contract. Rename `ChannelView.get()` to `current()` or `snapshot()`.                                                                                                                 |
| L9  | **No provider, no `useClient`, no `useSession`.** Every app hand-rolls a module-level client promise, `connect()` and `createSession`, then passes `session` down through props. v1 had all of these.                                                                                                                                                                                                                                                                                                                                                                                                          | `client-react/src/index.ts`                                                                   | **high**                  | `<AgentickProvider transport={http({ url })}>`, plus `const session = useSession({ appId, sessionId })` that returns `undefined` until ready, with create-or-resume semantics.                                                                                                                       |
| L10 | **Rendering a message needs spec knowledge.** `TimelineEntry` is a union that includes `kind: "boundary"`. Content is `ContentBlock[]`, and plain text needs `extractText` from `@agentick/spec`. `SessionHandle`, `extractText` and `TimelineEntry` are not re-exported from `@agentick/client`, so a chat UI imports a third package.                                                                                                                                                                                                                                                                        | `client-core/src/index.ts:93-120`                                                             | med                       | Re-export `SessionHandle`, `TimelineEntry`, `StreamEvent` and `extractText` from `@agentick/client`. Add a `messages(entries)` selector yielding `{ id, role, text, parts }`.                                                                                                                        |
| L11 | **README code that does not compile** (verified with tsc): (1) `e.message?.role` on a `TimelineEntry`, `client/README.md:128`; (2) `client.gateway.listApps()` used as a property rather than a method, `gateway/README.md:68,89,102,108` and `app/README.md:311,420,421`; (3) `client.progressView(scope)`, `client-core/README.md:1059` (not a member); (4) `snapshot` in the session verb table, `client-core/README.md:168` (does not exist). Also: `status: "active"` in the `listSessions` example compiles only because `SessionStatus` has an open `(string & {})` arm, and it matches no real status. | as listed                                                                                     | **high** for a docs site  | Fix each one. Add a CI step that extracts README code fences and typechecks them.                                                                                                                                                                                                                    |
| L12 | **The `offline` README config breaks `send`.** See A26.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `client-extensions/README.md` quick start; `offline.ts:8` vs `:150`                           | **high**                  | Remove `"session/send": "queue"` from the example. Throw when a queued method's result is not shaped as `{ enqueued }`, or make the sentinel a typed result.                                                                                                                                         |
| L13 | **Name collisions across the client/server line.** `createTool` exists in `@agentick/compiler-react` (server, `handler(input, deps)`) and in `@agentick/tool-executor/client` (browser, `handler(input, ctx)`). `useTimeline` in `@agentick/timeline/react` is a server-side compiler hook, and a browser developer will reach for it.                                                                                                                                                                                                                                                                         | `timeline/src/react/index.ts:14`; `tool-executor/src/client/index.ts`                         | med                       | Rename the browser one `createClientTool`. Prefix or relocate the server hooks, or at minimum warn loudly in the README where a browser developer lands.                                                                                                                                             |
| L14 | **Sending while a turn runs defaults to `steer`** (the message is injected into the running turn). What the second `session.send()` handle's `events()` yields in that case is unknown; I did not trace it. A naive chat will interleave two streams.                                                                                                                                                                                                                                                                                                                                                          | `spec/src/protocol/session-harness.ts:405-430`                                                | med                       | Document the client-side behaviour. Expose `session.status` through the chat hook so the UI can disable input, or have the hook queue sends.                                                                                                                                                         |
| L15 | **No optimistic user message.** The user's bubble appears only after the server round trip. The recipe is `timeline.append` plus manual dedup on `metadata.clientId`, and that dedup claim is untested.                                                                                                                                                                                                                                                                                                                                                                                                        | `timeline-view.ts:22-32`                                                                      | med                       | Build it into `useChat`: append optimistically, then reconcile when the server echo arrives, matching on `clientId`.                                                                                                                                                                                 |
| L16 | **No error state.** Errors surface only as `run.result` rejecting or the `events()` loop throwing. There is no `error` field and no `retry` / `reload`.                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `handles.ts`                                                                                  | med                       | `useChat().error` and `retry()`.                                                                                                                                                                                                                                                                     |
| L17 | **Bundle weight is unknown.** `client-core` imports `effect` (`Deferred`, `Effect`, `Stream`) and `@agentick/runtime` at runtime (`client.ts:14,69-73`). `@agentick/client` side-effect-imports all 10 capability `/client` subpaths, and its README concedes this is not tree-shakeable.                                                                                                                                                                                                                                                                                                                      | `client/src/index.ts:34-47`                                                                   | med                       | Measure and publish the gzipped size. Consider registering slots lazily.                                                                                                                                                                                                                             |
| L18 | **`session.close()` ends the server session**, so it is not safe to call on React unmount: a component that closes on unmount kills the conversation. Handles are memoized per session id (`handles.ts:246`), which helps.                                                                                                                                                                                                                                                                                                                                                                                     | `handles.ts:357-365`                                                                          | low                       | Document this. Add a client-only `release()` distinct from `close()`.                                                                                                                                                                                                                                |
| L19 | **Stale website and repo artifacts.** `website/docs/client-server.md` is v1 content (`@agentick/react`, `@agentick/express`, `createClient({ url })`, `session.send("Hello!")` used as an iterable). `website/docs/devtools.md` documents a package that no longer exists. `website/index.md:322` names express and nestjs. `packages/devtools`, `packages/agentick` (the metapackage CLAUDE.md describes), `example/react`, `example/express` and `example/v2` are untracked leftovers with no source.                                                                                                        | as listed                                                                                     | **high** for the new site | Delete or rewrite them, and make sure the new site cites none of them.                                                                                                                                                                                                                               |
| L20 | **Small inaccuracies.** (1) `example/v2-coding-agent/src/client.ts:25` says "Swap it for `webSocketTransport(url)`"; the real API is `websocket({ url })`. (2) The same file casts `(await handle.result) as SendResult`, which is unnecessary because the handle is already typed. (3) Root `README.md:277-278` imports `http` from the root specifier rather than `/client`, and redundantly imports `@agentick/timeline/client` next to the bundle.                                                                                                                                                         | as listed                                                                                     | low                       | Fix each one.                                                                                                                                                                                                                                                                                        |
| L21 | **The `client.send(sessionId, input)` shortcut takes `SendInput`, not `ClientSendInput`**, so `fanIn` is unavailable on it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `spec/src/client/client-protocol.ts:331`                                                      | low                       | Type it as `ClientSendInput`.                                                                                                                                                                                                                                                                        |
| L22 | **Verbose streaming discriminants.** There are about 30 `StreamEvent` types; a chat needs only `message-start`, `content-delta` and `message-end`. Nothing gives you "the text so far".                                                                                                                                                                                                                                                                                                                                                                                                                        | `spec/src/data/streaming.ts:115-205,585`                                                      | low                       | A `textStream(run)` helper, or `run.text()` returning `AsyncIterable<string>` (the equivalent of AI SDK's `textStream`).                                                                                                                                                                             |

---

## C) The real minimum "chat UI connected to an agent", as of today

All three files typecheck under strict tsc against the workspace source; `aisdk` and `@ai-sdk/openai` were resolved from `example/v2-real`. They have not been run. Exactly where the streaming overlay should clear relative to the timeline commit is unverified, so expect a possible one-frame gap or a brief duplicate.

**`lib/agentick-server.tsx`**

```tsx
import { createGateway, permissiveAuthorizer } from "@agentick/gateway";
import { fetchServerTransport, type FetchHandler } from "@agentick/transport-http/fetch";
import { reactCompiler, System } from "@agentick/compiler-react";
import { Timeline } from "@agentick/timeline/react";
import { aisdk } from "@agentick/model-ai-sdk";
import { openai } from "@ai-sdk/openai";

function Agent() {
  return (
    <>
      <System>You are a helpful assistant.</System>
      <Timeline />
    </>
  );
}

async function boot(): Promise<FetchHandler> {
  const { transport, handler } = fetchServerTransport({
    identity: async () => ({ principal: "demo-user" }), // your real auth goes here
    allowedHosts: ["localhost"],
  });
  // Without an authorizer, an authenticated principal is denied timeline/history (loadOlder).
  const gateway = await createGateway({
    transports: [transport],
    authorizer: permissiveAuthorizer(),
  });
  await gateway.listen(); // required before createApp
  await gateway.createApp(<Agent />, {
    appId: "chat",
    options: { compiler: reactCompiler(), model: aisdk(openai("gpt-4o-mini")) },
  });
  return handler;
}

const g = globalThis as { agentick?: Promise<FetchHandler> }; // survive dev hot reload
export const agentickHandler = (req: Request) => (g.agentick ??= boot()).then((h) => h(req));
```

**`app/api/agentick/route.ts`**

```ts
import { agentickHandler } from "@/lib/agentick-server";
export const runtime = "nodejs";
export { agentickHandler as GET, agentickHandler as POST, agentickHandler as DELETE };
```

**`app/chat/page.tsx`**

```tsx
"use client";
import { useEffect, useRef, useState } from "react";
import { createClient, type Client } from "@agentick/client";
import { http } from "@agentick/transport-http/client";
import { useHandle } from "@agentick/client-react";
import { extractText, type SessionHandle, type SessionExecutionHandle } from "@agentick/spec";

let clientPromise: Promise<Client> | undefined;
function getClient(): Promise<Client> {
  return (clientPromise ??= createClient({ transport: http({ url: "/api/agentick" }) }).then(
    async (client) => {
      await client.connect();
      return client;
    },
  ));
}

export default function ChatPage() {
  const [session, setSession] = useState<SessionHandle>();
  useEffect(() => {
    void getClient().then(async (client) => {
      const { sessionId } = await client.app("chat").createSession({ sessionId: "demo" });
      const s = client.session(sessionId);
      await s.timeline.loadOlder(50); // the live window starts empty; hydrate history by hand
      setSession(s);
    });
  }, []);
  return session ? <Chat session={session} /> : <p>Connecting…</p>;
}

function Chat({ session }: { session: SessionHandle }) {
  const entries = useHandle(session.timeline); // committed entries only
  const [draft, setDraft] = useState("");
  const [streaming, setStreaming] = useState(""); // live tokens are a separate stream
  const run = useRef<SessionExecutionHandle>(undefined);

  async function submit(text: string) {
    const current = (run.current = session.send({ messages: [{ role: "user", content: text }] }));
    try {
      for await (const ev of current.events()) {
        if (ev.type === "message-start") setStreaming("");
        if (ev.type === "content-delta") setStreaming((s) => s + ev.delta);
        if (ev.type === "message-end") setStreaming("");
      }
      await current.result;
    } finally {
      run.current = undefined;
      setStreaming("");
    }
  }

  return (
    <main>
      {entries.map((e) =>
        e.kind === "message" && (e.message.role === "user" || e.message.role === "assistant") ? (
          <p key={e.message.id}>
            <b>{e.message.role}:</b> {extractText(e.message.content)}
          </p>
        ) : null,
      )}
      {streaming && (
        <p>
          <b>assistant:</b> {streaming}
        </p>
      )}
      <form
        onSubmit={(ev) => {
          ev.preventDefault();
          void submit(draft);
          setDraft("");
        }}
      >
        <input value={draft} onChange={(ev) => setDraft(ev.target.value)} />
        <button type="submit">Send</button>
        <button type="button" onClick={() => void run.current?.abort()}>
          Stop
        </button>
      </form>
    </main>
  );
}
```

**Compared with the AI SDK:** that is 116 lines, against roughly 30 for `useChat` plus a `streamText` route. And this version still has:

- no optimistic user bubble;
- no error state;
- no busy state (sending mid-turn silently steers the running execution);
- no rendering of tool calls;
- a Stop button that aborts the whole session (L4).
