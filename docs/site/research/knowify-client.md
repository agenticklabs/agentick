# Knowify / Ernesto: how the app consumes the agentick client

Repo: `/Users/ryan/Documents/work/knowify/nx-knowify`, branch `master` @ `fb6bca2df0`. Every v2 `@agentick/*` package is pinned to `1.0.0-next.218`. In the agentick repo, `8aaaeeb0c` is the next.218 bump, and every "recent change" below landed after it (none of it is published yet).

## 1. UI framework and file map

It's Angular only, with no React client. Angular is `catalog:angular` and the components are standalone with signals. The panel is downgraded into the AngularJS shell with `@DowngradeComponent('k-assistant-v3')` (`k-assistant-v3.component.ts:973`) and mounted from `appframe-new/views/main-frame.html:21`. React 19 appears in the root `package.json` but not on the chat path. `apps/ai-portal` has no `@agentick` or ernesto-client imports.

There are three layers:

| Layer                         | Path                                                     | LOC                                                                                                                                                                                    | Role                                                                                                                                                                 |
| ----------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Framework-agnostic client lib | `libs/ernesto-client/src/`                               | ~3,380 non-test                                                                                                                                                                        | Folds (in-flight turn, committed timeline), tool-call view, task board, execution graph, runnable palette, channel views, slot registration, `uuidV7`, browser tools |
| Angular binding               | `libs/ernesto-client/src/angular/{client,index}.ts`      | 86 + 106                                                                                                                                                                               | `provideErnestoClient`, `fromHandle`, `bindCoalesced`                                                                                                                |
| App service and shell         | `apps/knowify-app/app/src/ui/components/k-assistant-v3/` | `conversation.service.ts` 2,066; `k-assistant-v3.component.ts` 2,162; `chat-mapping.ts` 605; `thread-list-source.ts` 305; `conversation-branches.ts` 311; `client-tool-routing.ts` 113 | DI, lifecycle, reconnect, send/abort, mapping to UI-kit shapes                                                                                                       |
| Presentational UI kit         | `libs/ui/src/components/chat/`                           | ~18.9k (all files)                                                                                                                                                                     | `k-chat-*` components; **zero** `@agentick` imports                                                                                                                  |

`k-assistant-v3/README.md` is stale. It says `conversation.service.ts` is 719 lines (it's 2,066) and that sends use `onBusy: "queue"` (the code uses `'steer'`, `conversation.service.ts:1806`).

**v1 leftovers:**

- `apps/knowify-app/app/src/ai/services/assistant-session.service.ts` (1,009 LOC) still imports `AgentickService` from `@agentick/angular` and `@agentick/client-v1`.
- So do `feedback-controller.service.ts`, `threads-controller.service.ts` and `mcp-app-bridge.service.ts`.
- None of them is referenced from the v3 render path. They reference each other, and v3 mentions them only in comments. I'm moderately confident they are dead code.
- `apps/knowify-app/package.json` still depends on `@agentick/angular ^0.15.4`, `@agentick/client-v1` (npm alias of `@agentick/client@^0.15.4`) and `@agentick/shared ^0.15.4`.

## 2. `@agentick/*` packages the client imports

`libs/ernesto-client/package.json`, all at `1.0.0-next.218`:

- `client-core`, `completions`, `elicitation`, `prompts`, `skills`, `spec`, `tasks`, `timeline`, `tool-executor`, `transport-websocket`, `utils`.
- The peer is `@angular/core ^20` (optional).

`apps/knowify-app/package.json`:

- v2 at next.218: `client-core`, `spec`, `tool-executor`, `utils`.
- v1: `@agentick/angular ^0.15.4`, `client-v1`, `shared ^0.15.4`.

Subpaths and symbols actually used:

- `@agentick/transport-websocket/client` (`websocket`)
- `@agentick/tool-executor/client`: `createTool`, `toolConfirmation`, `TOOL_CONFIRMATION_KIND`, `ToolConfirmationReply`, `ConfirmRequest`, and the `ToolCtxExtensions` augmentation
- `@agentick/tasks/client`: `TASK_STATUS_CHANNEL`, `TASK_PROGRESS_CHANNEL`
- `@agentick/client-core`: `createClient`, `channelView`, `foldProgress`
- `@agentick/spec/blocks` (`reasoning`)
- `@agentick/spec`: `isClientReady`, `isHandshakeFailed`, `isTransportError`, `InvalidMediaSource`, `sessionPersistEventQuery`, `sessionStatusEventQuery`, and many types

Slot registration happens as side-effect imports in `libs/ernesto-client/src/register.ts:16-46`:

- `timeline/client`, `elicitation/client`, `tool-executor/client`, `tasks/client`, `skills/client`, `prompts/client`, `completions/client`
- plus three Knowify wire rows: `./sitemap`, `./feedback`, `./seen`

## 3. Connection path

- **Transport:** WebSocket only on the browser. `provideErnestoClient` calls `createClient({ transport: websocket({ url: ernestoSocketUrl(resolved) }) })` (`libs/ernesto-client/src/angular/client.ts:60-62`).
- **URL and auth:**
  - `baseUrl` is `${environment.assistantApiUrl}api/gateway` (`k-assistant-v3.component.ts:172-176`), so the socket URL is `wss://…/api/gateway/ws?token=<jwt>` (`connection.ts:40-45`).
  - The token comes from `localStorage.getItem('verification-token')`.
  - It rides the query string because browsers can't set headers on a WS upgrade.
  - It's baked in at construction, so a transport reconnect replays a stale token. The code admits this at `connection.ts:36-39`: "Re-connecting is the only refresh today."
- **Client lifetime:**
  - `ERNESTO_CLIENT` is an injection token holding `Promise<Client>`, scoped to the component.
  - `connect()` is fire-and-forget (`client.ts:75`) because a rejected first dial used to poison the promise forever (`client.ts:64-74`).
  - `client.close()` runs on `DestroyRef` (`client.ts:79-81`).
  - A client middleware `stampCreationApp("ernesto")` stamps `appId` onto `session/send` (`connection.ts:62-68`). `ClientSendInput` has no `appId` slot, and the gateway hosts several apps, so an unstamped send throws `AppAmbiguousError`.
- **Sessions:** "create early, persist late."
  - A new chat mints a `uuidV7()` id and calls `client.app(appId).createSession({ sessionId })` without `eager` (`conversation.service.ts:~1352-1357`).
  - A resumed thread calls `client.request('session/get', { sessionId })` (`:~1367`). If that returns `null`, the service mints a replacement, starts a new chat and tells the user.
  - Forks and replies use `session.fork(entryId)` / `session.reply(entryId)` and are adopted (`:1154-1228`).
  - Delete calls `client.app(appId).destroySession(id, { reason })` (`:1230-1236`).
  - Handles come from `client.session(sessionId)`, which is memoized.
- **Reconnect is a target/actual convergence loop** (`conversation.service.ts:535-575`, `1247-1283`).
  - `desired` is the thread the panel wants, and `readyEpoch` counts completed handshakes (from `client.onReadinessChange`, `:982-996`).
  - Every handshake re-runs `openSession`, because "EVERY session surface dies with the wire: the client's subscriptions are not resurrected by a reconnect" (`:538-545`).
  - A manual retry calls `client.reconnect()` (`:644-660`).
  - The status dot folds `onStateChange` and `onReadinessChange` into five states (`:593-616`).
- **Client tools:** `ClientToolRouting.attach` calls `session.clientToolCalls.use(tools, { ctx: call => ({ foreground }) })` (`client-tool-routing.ts:87-89`). It re-declares on every handshake epoch because declarations are connection-scoped and die on reconnect (`:37-46`).
- **Thread list:**
  - Pages come from `client.gateway().listSessions({ internal:false, anchored:false }, { limit, cursor })` (`thread-list-source.ts:186-197`).
  - Live updates come from `client.gateway().events(sessionStatusEventQuery())` and `events(sessionPersistEventQuery())` (`:237`, `:277`).
  - Per-row status is derived from `metadata.lastOutcome`, `lastOutcomeAt`, `seenAt` and `threadsAttention` (`:43-61`).
- **Server side of auth:**
  - The HTTP `identity` callback reads the `kauth` header or `Authorization: Bearer` (`apps/assistant-api/src/v2/module.ts:780-806`).
  - The WS transports use `authSource` with `allowQueryToken: true` and an env-driven `allowedOrigins`. They're mounted twice, at `/api/gateway/ws` and at the legacy `/api/agentick/ws` (`:1154-1185`).
  - The principal is `tenant:user`, and hooks stamp `metadata.principal` from the authenticated identity (`libs/ernesto-v2/src/gateway/auth.ts:48-81`).

## 4. How the UI gets state

| Surface                                                     | Used?                                                                                                                                                                                                                                                                        | Where                                    |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `session.timeline` `list`/`subscribe`                       | yes, via `fromHandle`                                                                                                                                                                                                                                                        | `conversation.service.ts:~1499-1501`     |
| `session.timeline.append` (optimistic echo, local overlays) | yes                                                                                                                                                                                                                                                                          | `:1656`, `:1747`, `:1983`                |
| `session.timeline.loadOlder(100)`                           | yes, for hydrate and scroll-back                                                                                                                                                                                                                                             | `:2027-2066`                             |
| `session.timeline.compact`                                  | yes                                                                                                                                                                                                                                                                          | `:785`                                   |
| `session.status` (a `ChannelView`)                          | yes; seeds `serverBusy` (`running`/`input_required`)                                                                                                                                                                                                                         | `:1483-1493`                             |
| `session.elicitations`                                      | yes; split into tool confirmation vs. generic asks                                                                                                                                                                                                                           | `:1503`, `:853-879`                      |
| `session.clientToolCalls.use`                               | yes                                                                                                                                                                                                                                                                          | `client-tool-routing.ts:87`              |
| `session.tasks`                                             | only for `cancel` (`:797`). Status and progress come from Knowify's own `taskStatusView`/`taskProgressView` using `channelView` with `{ kind: "session-tree" }`, because `session.tasks` is pinned to session scope (`:1465-1474`, `libs/ernesto-client/src/tasks.ts:25-33`) |                                          |
| `channelView`                                               | yes: `notice`, `reflection`, `task-status`, `task-progress` (Knowify-defined channels)                                                                                                                                                                                       | `notice.ts:35-45`, `reflection.ts:27-37` |
| `session.onProgress`                                        | yes; drives only the compaction progress bar, filtered by `surface:'timeline'` plus a structural `op` check                                                                                                                                                                  | `:1449-1462`                             |
| `handle.events()`                                           | yes; fed into `foldStreamingTurn`                                                                                                                                                                                                                                            | `:1811`                                  |
| `handle.result`                                             | yes; used for stop reason, the "incomplete" notice and error classification                                                                                                                                                                                                  | `:1832-1898`                             |
| knobs                                                       | **not used** anywhere in the client                                                                                                                                                                                                                                          |                                          |
| Other                                                       | `session.dryRun` (context preview), `session.modelInfo()`, `session.sitemap.has/declare`, `session.feedback.submit/retract`, `session.seen.mark` (Knowify wire rows), `session.fork/reply`                                                                                   |                                          |

**Merging the stream with committed entries.** This is the core of what Knowify built.

- `foldStreamingTurn` (`streaming-turn.ts`, 998 LOC):
  - It is delta-first: blocks are addressed by `tick` + `blockIndex`, and a `content` summary replaces its deltas.
  - It tracks segments by kind (`internal` / `action` / `response`), tool-call views with the four-way outcome, per-tick cost, spawned children via `originCallId`, and `fanIn` progress.
  - It reads `executionId` from the first event.
- `foldCommitted` (`conversation.ts:589-617`) follows three rules (`conversation.ts:16-33`):
  1. Tool results fold onto their calls.
  2. An optimistic echo is deduped by `metadata.clientId`, and the copy stamped with `executionId` wins.
  3. While the turn runs, the stream renders instead of that execution's committed assistant/tool entries. The timeline takes over once the turn is `settled && committed`, where a `boundary` entry counts as committed.
- The service memoizes the committed half separately so it doesn't recompute per token:

  ```ts
  private readonly committed = computed<CommittedFold>(() => {
    const view = this.view(); if (!view) return EMPTY;
    return foldCommitted(view.entries(), { executionId: this.liveExecutionId(), settled: this.settled() });
  });
  readonly items = computed(() => { const fold = this.committed(); const turn = this.live(); …
    return turn && executionId && fold.showsTurn ? [...fold.items, ...turnItems(turn, executionId)] : fold.items; });
  ```

  (`conversation.service.ts:676-697`). The live turn is written into one long-lived signal through `bindCoalesced`, at most once per animation frame (`:1813-1820`; `angular/index.ts:75-106`).

**Optimistic user message.** The client mints `clientId = crypto.randomUUID()`, appends `{ id: clientId, role:'user', metadata:{ clientId } }`, then sends the same `clientId` in the message metadata (`:1653-1668`).

**Busy state:**

- `isExecuting = (live && !settled) || serverBusy` (`:709-711`).
- `openExecutions` (`:249-270`) derives running executions from entries with no boundary, via `openExecutionsOf`. It then uses `session.status` as a tiebreaker to prune orphans after a server was killed mid-run.
- An effect clears `serverBusy` when a `boundary` entry arrives (`:903-911`).
- `isStreaming` is true when the turn has segments and hasn't settled (`:812-815`).

**Stop.** `abort()` calls `view.session.abort()` (`:1942-1944`). Sending a new message also declines any pending tool confirmations (`:1626-1630`).

**Errors:**

- A server-side failure shows as a `failed` boundary row in the fold (`FAILURE_KIND`), with a retry that re-sends the user row above it (`:1901-1940`).
- A send rejection is classified in `.catch`:
  - `isTransportError(cause)` with kind `closed` or `connection` is ignored, because the execution survives the socket (`:1854`).
  - `InvalidMediaSource` maps to an attachment error (`:1867`).
  - Anything else becomes the banner "The assistant could not answer" (`:1882-1897`).
- An `outcome.stopReason` on `handle.result` produces `incompleteStopNotice` (`:1840-1841`).

**History.** `loadOlder(100)` opens on the tail and walks backward, and `page.done` drives `atHistoryHead`. A failed page deliberately does not claim the head (`:2038-2066`).

- `loading` settles on the first `timeline.subscribe` fire, with a 300 ms timer as backstop (`:1553-1569`).
- The "no tail-first history" gap in `libs/ernesto-client/README.md` ("Roadmap & known gaps") is **stale**. The service's own comment and agentick's `timeline-handle.ts:158` ("walks DOWN") show that `loadOlder` is tail-first at next.218.

## 5. What Knowify built that a `useChat`-style binding would provide

**The lib (`@knowify/ernesto-client`) is almost entirely generic.**

| Piece                                                                                           | LOC       | Generic?                                                                                                                                            |
| ----------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `foldStreamingTurn` (`streaming-turn.ts`)                                                       | 998       | Generic: the in-flight turn reducer (segments, tool calls, ticks, cost, spawn tree, fanIn progress)                                                 |
| `conversationItems` / `foldCommitted` / `foldTimeline` / `openExecutionsOf` (`conversation.ts`) | 632       | Generic: the committed fold, the three merge rules, failure/event rows. Knowify-flavored parts: feedback snapshots and `MessageSource` pass-through |
| `ToolCallView`, `deriveLabel`, `extractResultText` (`tool-calls.ts`)                            | 259       | Generic, but hardcodes the `_summary` narration field (`tool-calls.ts:116`)                                                                         |
| `executionGraph`, `costLabel`                                                                   | 185       | Generic                                                                                                                                             |
| `taskBoard` / `taskStatusView` / `taskProgressView`                                             | 282       | Generic; exists because `session.tasks` can't widen to the session tree                                                                             |
| `createRunnableRegistry` / `sessionPalette`                                                     | 451 + 111 | Generic: one palette over tools, prompts, skills and local commands                                                                                 |
| `noticeView`, `reflectionView`                                                                  | 45 + 37   | Knowify channels over the generic `channelView`                                                                                                     |
| `stampCreationApp`, `ernestoSocketUrl`                                                          | 68        | Framework-gap shims                                                                                                                                 |
| `fromHandle`, `bindCoalesced`                                                                   | ~50       | Generic Angular `useSyncExternalStore` equivalents                                                                                                  |
| `navigate_to`, dom-map tools, sitemap/feedback/seen rows                                        | ~250      | Knowify-specific                                                                                                                                    |

The binding layer is small because the handles already share a `get`/`subscribe` shape:

```ts
export function fromHandle<T>(read: () => T, subscribe: (l: () => void) => () => void): Bound<T> {
  const state = signal<T>(read());
  return { value: state.asReadonly(), release: subscribe(() => state.set(read())) };
}
```

(`libs/ernesto-client/src/angular/index.ts:52-58`)

**The app service (`ErnestoConversation`, 2,066 LOC)** is Angular `@Injectable` with signals, `computed` and `effect`. It uses no RxJS; `for await` is used over the gateway event streams.

Public API shape:

- Signals: `items`, `isExecuting`, `isStreaming`, `hasOpenTurn`, `openExecutions`, `error`, `incompleteNotice`, `status`, `connectionHint`, `usable`, `readyEpoch`, `loading`, `loadingSessionId`, `isHydrating`, `atHistoryHead`, `confirmation`, `asks`, `tasks`, `graph`, `runnables`, `latestReflection`, `latestNotice`, `contextUsage`, `compaction`/`isCompacting`, `origin`, `branchedAt`, `assistantName`, `sessionId`.
- Verbs: `open`, `openNew`, `openFork`, `openReply`, `destroyConversation`, `send(text, extraBlocks)`, `runAppended`, `run(name, args)`, `retry`, `canRetry`, `abort`, `respondToConfirmation`, `loadOlder`, `compact`, `cancelTask`, `previewContext`, `submitFeedback`, `retractFeedback`, `reconnect`, `completeArg`.

Roughly, about 60% of it is generic chat-binding machinery that a `useChat` would own:

- the reconnect convergence loop (`:535-575`, `:1247-1283`)
- mirroring client state and readiness (`:970-1006`)
- the open/teardown generation guard
- live-turn binding with coalescing
- optimistic send
- busy/serverBusy/openExecutions
- abort
- confirmation vs. ask split
- loading settle
- `loadOlder` paging
- send-error classification
- retry
- the compaction hold

The Knowify-specific remainder:

- sitemap declaration via the AngularJS `$state` injector (`:1285-1318`)
- client metadata stamping (`:1774-1788`)
- feedback, seen receipts, branches/origin UI, notices and reflection, model-info gauge, local commands

## 6. Server side, and what breaks on the unreleased agentick changes

**How it's composed:**

- `createErnestoGateway` (`libs/ernesto-v2/src/gateway/index.ts:243-286`) runs `createGateway({ transports, sessionIndex, wireExtensions, extensions, connectors, credentials, journal, bus, authorizer })`, then `gateway.hook(principalOverrideHooks)`, then `listen()`, then `gateway.createApp({ appId, rootElement, options })`.
- The authorizer defaults to `permissiveAuthorizer()` (`:211`).
- Transports come from `apps/assistant-api/src/v2/module.ts`: `fetchServerTransport({ security:'host-managed', path:'/api/gateway', identity })` (`:778-806`), driven from Nest middleware, plus two `webSocketServerTransport`s (`:1154-1185`).
- Stores come from `createErnestoV2Stores` and are durable Postgres, including the session store (`backend = 'knowify-ernesto-v2'`, `store-adapters/knowify-session-store.ts:137`).
- Extra wiring:
  - `onSessionCreate(refuseDeletedSessions)`
  - a custom `onBeforeWireAppDestroySession: requireThreadOwnership` (`module.ts:1199-1206`)
  - two more apps through `ernesto.gateway.createApp({...rootElement...})`: `email-classifier.ts:140` and `curator.ts:22`
- Every app passes `compiler: reactCompiler()` explicitly (`apps/ernesto/index.ts:281`, `curator/index.ts:65`, `comms-ingestion/index.ts:151`). `apps/assistant-api/src/v2/gateway.ts` is the **v1** gateway (`@agentick/core`/`gateway ^0.15`) and runs alongside.

**Breakage audit:**

| Change                                                                 | Impact on Knowify                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Confidence                                           |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `rootElement` → `root` (`c5d5de952`)                                   | **Breaks.** `gateway.createApp({ rootElement })` at `libs/ernesto-v2/src/gateway/index.ts:275`, `apps/assistant-api/src/v2/email-classifier.ts:140`, `curator.ts:22`. `CreateAppInput.root` is required (`spec/src/protocol/gateway-harness.ts:101`), so the types fail and at runtime the root is undefined. `Omit<AppHarnessOptions,'rootElement'\|'appId'>` at `apps/ernesto/index.ts:127`, `comms-ingestion/index.ts:59`, `curator/index.ts:38` now leaves the required `root` in the type, so those break too. There are 25 `rootElement` mentions in total. Positional `createApp(rootElement, opts)` from `@agentick/app/react` (`app.ts:111`) is fine.                                                                                                                                                                                                                                                                                                                                            | high                                                 |
| Base `createGateway` now takes function roots; `/react` takes elements | Runtime is likely fine because each app passes `compiler: reactCompiler()`. Knowify imports `createGateway` from `@agentick/gateway` (base), which is typed `GatewayHarness<AgentFn>`, so element roots are probably a type error. Fix: import from `@agentick/gateway/react`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | moderate                                             |
| Implicit conversation removed (render rule)                            | **Mostly safe.** Every root places `<Timeline>`: the Ernesto root through `KnowifyTimeline` (`agent/components/timeline.tsx:394`), plus curator, extractor and comms-ingestion. The Ernesto root also places `<Resources />` and `<McpServers />` explicitly (`agent/agent.tsx:138-139`). Two things break: `<Timeline>{(entries, _budget, seqs) => …}` (`timeline.tsx:395`) now receives one object `{ entries, budget, seqs }` (`1c77601a6`), and `import { McpServers, Resources } from '@agentick/compiler-react'` (`agent.tsx:52`) moved to `@agentick/resources/react` / `@agentick/mcp/react`. Child/other roots with `withMCP` (comms-ingestion) may now emit `UNPLACED_CONTENT` for `mcpServers`.                                                                                                                                                                                                                                                                                                | high (callback, imports); moderate (diagnostics)     |
| Narration off by default                                               | **Silent behavior regression.** No `narrate` is set anywhere (only a comment at `ports.ts:209`). The system prompt tells the model "Every tool call has an optional `_summary` field" (`agent/components/identity.tsx:973-995`), but it will no longer be in the schemas. Client labels use `presentation.narration ?? presentation.summary` (`streaming-turn.ts:313`) and pre-dispatch `input._summary` (`tool-calls.ts:116-148`), so tool chips fall back to the tool summary or arg-derived labels. Fix: `narrate: true` in the Ernesto app options.                                                                                                                                                                                                                                                                                                                                                                                                                                                   | high                                                 |
| `session.close` → `end` (planned)                                      | **No client impact.** The client never calls `session.close()`; the code comments say so explicitly (`conversation.service.ts:1491`, `1538`). It uses `destroySession`. `.close()` calls there are on `ChannelView`s, the palette and `client.close()`. No v2 server `session.close` found (the `extract-document.ts:272` call is v1). If `ChannelView.close` or `Client.close` are renamed too, that's `conversation.service.ts:1493`, `1529-1532` and `angular/client.ts:80`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | high                                                 |
| Imports moving to `agentick/react` / metapackage                       | **No direct impact today.** Knowify imports scoped `@agentick/*` packages only. But the unscoped name `agentick` is **v1** in Knowify: `catalog:agentick` in `pnpm-workspace.yaml` pins v1 packages at `^0.15.x`, and v1 `libs/ernesto` imports `from "agentick"` in about 17 files. Adopting the v2 metapackage needs a pnpm alias or deleting v1 first. `^0.15` won't resolve `1.0.0-next`, so nothing breaks by accident.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | high                                                 |
| No default authorizer / `ownerOnly` (`64ad1ce37`)                      | **Breaks at import.** `permissiveAuthorizer` is deleted (`gateway/index.ts:17`, `:211`); `staticAuthorizer`, `claimsAuthorizer` and `unconfiguredAuthorizer` are also renamed or gone. **Semantic trap:** old `permissiveAuthorizer` enforced the same-principal target rule (`target-principal-mismatch`), but new `allowAll()` allows other principals' sessions. Knowify's tenant isolation relies on that rule (see the doc comment at `gateway/index.ts:58-66` and `apps/ernesto/guards.ts:17`). The correct migration is **`ownerOnly()`**; a mechanical rename to `allowAll()` would open cross-tenant session access. `ownerOnly` also refuses `unowned` sessions for authenticated callers. Host-created sessions without a principal would become unreachable over the wire; impact unknown. `AuthorizerRequiredError` doesn't apply because an authorizer is always passed. `PartialDurabilityError` shouldn't fire: the Ernesto session store is durable, and email-classifier has no stores. | high (break, trap); unknown (unowned-session impact) |

**Other unreleased breaks I found beyond your list:**

- `useSession` was renamed `useSessionInfo` (`99bf52bf9`). Four files break: `agent/components/{user-context,timeline,rag-context,thread-context}.tsx`.
- Core `createTool` was replaced by `defineTool` (`7e0009f78`): **34** imports `from '@agentick/tool'` across `libs/mcp-v2` and `libs/ernesto-v2`.
- The browser `createTool` now imports from `agentick/client` (was `@agentick/tool-executor/client`): `libs/ernesto-client/src/tools/navigate_to.tool.ts:1`, `get_node_map.tool.ts:1`, `client-tool-routing.spec.ts:17`, and the `libs/dom-map/README.md:199` example.
- `compiler-react`'s `createTool` still exists (24 imports, unaffected).

## 7. Pain points in their code

Framework gaps, each with the workaround Knowify built:

1. **Subscriptions aren't resurrected on reconnect.** The whole convergence loop exists for this (`conversation.service.ts:535-575`), as does per-epoch re-declaration of client tools (`client-tool-routing.ts:37-46`).
2. **Token baked into the WS URL.** A reconnect reuses a stale token (`connection.ts:36-39`).
3. **`ClientSendInput` has no `appId`.** Worked around with the `stampCreationApp` middleware (`connection.ts:47-68`).
4. **`handle.executionId` is `""` until the send resolves.** The id is read from the fold instead (`streaming-turn.ts:183-197`, `conversation.service.ts:218-233`). next.218's `handles.ts:606` already learns it from events, so the workaround and its comments are redundant now.
5. **`handle.events()` is single-consumer** (MultiplexedStream). The graph has to be a projection of the same fold (`conversation.service.ts:715-722`).
6. **`session.tasks` can't widen to the session tree, and nothing folds `task-progress`.** Hence Knowify's own `taskStatusView` (`tasks.ts:25-33`).
7. **`TODO(agentick-op-filter)`** (`:1443`): the published `OnSignalOptions` has no `op` filter, so `(event as { op?: string }).op` is read structurally (`:1452`).
8. **`TODO(session-busy-compaction)`** (`:1636`): `onBusy` doesn't cover compaction, so sends are held client-side.
9. **`TODO(refused-send-echo)`** (`:1863`): there's no withdraw for an optimistic `timeline.append` when the send door refuses.
10. **`TODO(window-id-dedup)`** (`conversation.ts:403`): the timeline window can yield the same entry id twice.
11. **`TODO(connection-scoped-declarations)`** (`:1321`): sitemap and client tools are re-declared per session, when they're really per connection.
12. **Dispatched palette results aren't on the timeline.** They're spliced in as a local-only assistant row (`:1970-2008`).
13. **No client→session channel publish.** The MCP-App bridge is disabled for v3 (`k-assistant-v3.component.ts:257-266`).
14. **Untyped gateway event payloads:**
    - `envelope.payload as SessionStatusFrame`
    - the persist payload unwrapped from `{ result? } | record` (`thread-list-source.ts:241-244`, `conversation-branches.ts:299-302`)
    - `client.gateway().events(query as never)` (`conversation-branches.ts:277`)
    - `client.request('session/get') as GatewaySessionEntry | null` (`thread-list-source.ts:217`)
    - `handle.result` hand-annotated as `{ stopReason?; ticks? } | undefined` (`:1833`)
15. **Loading settle uses a 300 ms timer backstop**, because `subscribe` doesn't fire on subscribe (`:1553-1569`).
16. **Orphaned executions** after a server kill have no boundary, so `openExecutions` needs a `session.status` tiebreaker (`:249-270`).
17. **Leftover diagnostics:** a `TEMPORARY` instance counter and `console.log` for a socket-flakiness diagnosis (`:186`, `:882-886`).
18. **Stale docs:** the lib README's "no tail-first history" gap, and the v3 README's LOC and `queue` claims.
19. **AngularJS `$state` via `window.injector` casts** (`:1286`, `navigate-to.handler.ts:32`). These are host glue, not agentick.
