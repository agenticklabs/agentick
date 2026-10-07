# Parent, owner, scope: every relationship in the tree today

Research inventory, 2026-10-01, working tree of `feat/crossings` read as-is (uncommitted crossings work included). Nothing here is a proposal beyond what the evidence supports. Line numbers are against that working tree.

## 1. The problem in five lines

1. `BaseHarness` has one constructor edge, `interceptorParent`. It carries live interceptor push-down and, through `telemetryParent = options.interceptorParent`, the fallback tracer.
2. The proposal under review renames it `parent` and makes interceptors, telemetry and config cascade by walking ancestors.
3. The code holds at least twelve other relationships that use the words parent, owner, child, scope, inherit or cascade. They link different pairs of objects, are set up at different times, and carry different things.
4. For the same pair of objects they often disagree. A spawned worker session's spawn parent is a session, its interceptor parent is the app, its bus has no session above it, and its owner for closing is the spawning session.
5. A single `parent` edge is safe only for the relationships that really share one tree. This document lists which ones those are.

---

## 2. Inventory

### 2.1 Summary table

| #   | Relationship                                                                                                          | Relates                                                           | Direction · cardinality                                                     | What flows                                                                               | Set up                                  | Torn down                                    | Live or snapshot                                                 |
| --- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------- |
| 1   | Interceptor inheritance, structural (`inheritedInterceptors` + `interceptorParent`)                                   | harness → harness                                                 | child points up, parent keeps a Set of children · one parent, many children | guards, `.use` middleware, command hooks, chunk-hook carriers                            | constructor only                        | child `close()` detaches                     | both: snapshot seeds, then live push                             |
| 2   | Interceptor scope, per call (call-scoped middleware)                                                                  | a send's fiber → every op it reaches                              | dynamic extent · no fixed parent                                            | lifecycle forwarders, model-facade interceptors, tree interceptors, telemetry enrichment | each `send`                             | when the effect ends                         | live for the call                                                |
| 3   | Telemetry fallback (`telemetryParent`)                                                                                | harness → harness                                                 | child to parent, recursive · one                                            | tracer, provider span attributes                                                         | constructor (same value as #1)          | never cleared                                | live read; provider set late via `adoptTelemetry`                |
| 4   | Substrate parent (`HarnessShell`, positional defaults, factory slots)                                                 | constructing scope → harness substrate                            | one upstream per slot                                                       | journal / bus / inbox / pendingStore instances, `metadata`, an `onClose` registrar       | constructor                             | through the `onClose` the factory registered | snapshot (instances chosen once)                                 |
| 5   | Bus fan-in (`LocalEventBus.parent`) and the scope-node tree                                                           | bus → bus                                                         | child appends to parent · one upstream                                      | events, upward only; reads stay local                                                    | bus construction / node lease           | `close()`; node refcount release             | live                                                             |
| 6   | Emission target (`withEmissionBus`)                                                                                   | a send's fiber → every emitting harness                           | dynamic · innermost wins                                                    | the bus that events land on                                                              | each execution                          | when the effect ends                         | live for the call                                                |
| 7   | Event-scope stamp (`parentScope`, `principal`, ambient scope inheritance)                                             | harness → its owning session's coordinates; ambient op → child op | static stamp plus dynamic merge                                             | `sessionId`, `principal`, crossing dimensions                                            | constructor (static), each op (ambient) | n/a                                          | static: snapshot; ambient: per op                                |
| 8   | Causality (`opId`/`parentOpId`, `tickId`, `traceparent`/`traceLink`)                                                  | op → op, span → span                                              | child op to parent op · one                                                 | causal parent id, trace parent or link                                                   | each op                                 | n/a                                          | per op                                                           |
| 9   | Lifetime ownership (crossings `Owner`, `onClose`, hand-written close lists, registries)                               | harness → its own work; container → contained                     | various · see §2.10                                                         | interruption, release order                                                              | constructor + each acquire              | `close()`                                    | live                                                             |
| 10  | Containment registries (`gateway._apps`, `app.registry`)                                                              | gateway → apps, app → sessions                                    | one container, many                                                         | lookup, LRU eviction, shutdown iteration                                                 | creation                                | close / dispose                              | live                                                             |
| 11  | Spawn subordination (`parentSessionId`, `_children`, `spawnPath`)                                                     | session → worker session                                          | child names parent · one parent, many children                              | dispose-on-close, abort, escalation route, principal, lineage, depth limit               | `spawn()`                               | parent close/abort disposes the child        | live (registry) + durable (record)                               |
| 12  | Branch derivation (`from`)                                                                                            | session → source session                                          | one source                                                                  | a copy of durable state up to an anchor                                                  | `fork`/`reply`/`branch`                 | never (durable)                              | snapshot at genesis                                              |
| 13  | Escalation chain                                                                                                      | task → owning session → spawning session → … root                 | one hop up per step                                                         | an `elicit` request, answered on the way back                                            | each escalation                         | when the ask settles                         | per request                                                      |
| 14  | Authorization owner (`principal`)                                                                                     | session/harness → the identity it acts for                        | one                                                                         | stamped principal, record ownership, authorizer input                                    | constructor                             | n/a                                          | snapshot                                                         |
| 15  | Value layering (knobs `parentLayer`, gates `parent`, config default chains, tool binding rank, namespace map overlay) | layer → fallback layer                                            | one fallback · read-through or merge                                        | values                                                                                   | constructor                             | n/a                                          | knobs/gates: read-through (live); config: merged once (snapshot) |
| 16  | Dependency provision (installer handles, `provideToolCtx`, `registerNamespace`)                                       | host → extension                                                  | host hands down handles                                                     | substrate, interceptor handle, bridges, ctx slots                                        | install                                 | `installer.onClose` / unsubscribe            | mixed                                                            |
| 17  | Hosting a shared singleton (compiler mounts, lifecycle forwarders on the shared loop, app-scoped task store)          | app-shared harness ↔ per-session tenant                           | one host, many tenants, keyed                                               | render state, lifecycle hooks filtered by mount                                          | session construction                    | session teardown                             | live                                                             |
| 18  | Abort-signal propagation                                                                                              | app signal → session → spawned worker                             | parent to child · one                                                       | cancellation                                                                             | construction / spawn                    | `once` listeners, removed on close           | live                                                             |
| 19  | Inbox addressing                                                                                                      | harness ↔ flat address space                                      | none: explicitly no parent                                                  | messages; `parentOpId` rides the envelope                                                | constructor                             | `close()` detaches the address               | live                                                             |

Plus two minor areas checked and found not to add new parent relationships: the client (§2.20) and the cluster wrappers (§2.21).

### 2.2 Interceptor inheritance, structural

**Mechanism.** A child receives two options: `inheritedInterceptors`, a copy of the parent's `resolvedInterceptors()` taken at construction, and `interceptorParent`, a live pointer (`base-harness.ts:420`, `:434`). The constructor copies the snapshot into `this.inherited`, then calls `interceptorParent.attachInterceptorChild(this)` (`:1164-1167`). After that, `registerOwn` pushes every new registration to every live child, recursively (`:714-725`, `:792-807`), and its unsubscribe removes it again by identity. `close()` detaches the child (`:2486-2497`). At each op the runner reads `[...inherited, ...own]` with no walk up the tree (`:1244`). Chunk-hook carriers travel through the same chain and are moved onto the command runner on arrival (`:738-771`, `:1260`).

**Edges actually wired in production:**

| Parent  | Children                                                                                                                                                                                                                                                                                | Evidence                                                                                                                                                   |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gateway | every hosted app; credentials; connectors; harnesses that gateway extensions build                                                                                                                                                                                                      | `gateway/harness.ts:1515`, `:674`, `:701-702`, `:845-849`                                                                                                  |
| app     | language/image/embedding/decision executors (including ones created at runtime), credentials (standalone), compiler, loop, the session, the session's elicitation / tasks / resources / tool executor, every harness an app or session extension builds with `inheritedFrom(installer)` | `app/harness.ts:1378-1379`, `:1394-1395`, `:1408`, `:1421-1454`, `:1520-1546`, `:2852`, `:2890`, `:2911`, `:3034`, `:3075`, `:3134`, `:1741-1742`, `:1864` |
| session | timeline, knobs, state, gates; the fallback elicitation / tasks / resources that `buildSessionBridges` builds only when the app passed none                                                                                                                                             | `session/harness.ts:1150-1151`, `session-bridges.ts:255-257`                                                                                               |

**Harnesses that are left out.** A harness joins the cascade only if its construction site spreads the options in. These do not: `withKnobs` (`knobs/extension.ts:61-68`), `withLive` (`live/extension.ts:57-68`), the `withMCP` client harness (`mcp/integration/with-mcp.ts:554-578`), `SandboxHarness` (`sandbox/harness.ts:279-292`), and `withCompletions`, which leaves it out on purpose (`completions/extension.ts:51-69`). A harness outside the cascade is also outside telemetry fallback (§2.4), because both use the same field.

**The snapshot is required, not redundant.** For per-session sub-harnesses the snapshot is `[...app.resolvedInterceptors(), ...hooksToMiddlewares(createSession({ hooks }))]` (`app/harness.ts:2821-2824`). The live parent is the **app**, and the session's declarative hooks do not live on the app. Without the snapshot, those hooks would never reach the sub-harnesses. The open finding that says "the live relation alone could seed the initial set" is true only where the snapshot equals the parent's own resolved set: the app spine, the bridges, gateway children.

**What `session.use()` reaches.** It reaches the session's own ops and its bridges (timeline, knobs, state, gates). It does not reach the app-built elicitation, tasks, resources or tool executor, or any extension harness, because all of those have the app as live parent. This is already a curated finding ("a session's sub-harnesses are built in two places with two interceptor parents"). One result: the built-in timeline (parent: session) and a `withTimeline`-installed timeline (parent: app, `timeline/extension.ts:83`) inherit different interceptor sets.

**A session extension's `installer.hook()` lands on the app.** The session installer's `hook` calls `self.hook(...)` on the **app** (`app/harness.ts:1866-1871`). The comment says this is because the session does not exist yet at install time. It is removed when that session closes. Until then, through the app's live push, it wraps the ops of **every** session in the app and of the app-shared loop and executors. The only test (`app-extensions.spec.ts:216`) covers an app-target extension with a single session. Nothing tests that it reaches sibling sessions. Confidence that it does: high, from the code path.

**Tests.** `runtime/__tests__/structural-middleware.spec.ts` covers pull at construction, push after construction, grandchildren, guard veto, unsubscribe cascade, and a closed child no longer receiving pushes (`:95-285`). Also `definition-interceptors.spec.ts`, `app-hooks-reach-session.spec.tsx:87` (a hook added after `createSession` reaches the session), and `gateway-app-live-link.spec.ts:87`, `:116` (a later gateway hook reaches a per-session tool executor; unsubscribe cascades). **Untested:** that an escaping harness (withKnobs, withLive, MCP client, sandbox) is outside the cascade; that a session-installer hook reaches sibling sessions; that `session.use()` does not reach app-parented sub-harnesses.

**Stale prose.** `app/harness.ts:2824-2826` (`TODO(adr-84)`: "the gateway does not link to apps at all yet") is contradicted by `gateway/harness.ts:1515` and its test. `app/harness.ts:2836-2841` ("No parent pointer, one threaded value") is contradicted by `interceptorParent: this` on the same constructors. `session/harness.ts:635-637` ("once the gateway links") is stale. The class comment at `knobs/harness.ts:42-44` calls interceptor inheritance a "construction-fold", which it no longer is.

### 2.3 Interceptor scope, per call

`withCallMiddleware` stores middleware in a FiberRef that every nested `runOperation` reads. The list is composed outermost of the harness's own list (`operation-runner.ts:395-396`, `middleware.ts:828-855`). The session wraps each execution with four groups: lifecycle forwarders, model-facade interceptors, the tree-interceptor forwarder, and telemetry enrichment (`session/harness.ts:3700-3720`). The runtime README states the reason (`runtime/README.md:461-463`): the loop, executor and compiler are construction **siblings** of the session, so a per-session concern can reach them only through the call, not through the structure. This scope follows the **call**, not any tree. A `<Model>` swapped in for one tick is outside every construction tree and is reached only this way (`lifecycle-projection.ts:36-48`).

Tree interceptors (`useGuardToolDispatch` and similar) are kept per compiler mount and **pulled per op** by one call-scoped forwarder that closes over the mount id (`session/harness.ts:772-787`, `:1259-1261`).

**Tests:** the lifecycle-projection and tree-interception specs in session and compiler, and `host-door-telemetry.spec.tsx:188` (a per-send `functionId` does not leak into a later host-door span).

### 2.4 Telemetry fallback

`this.telemetryParent = options.interceptorParent` (`base-harness.ts:1157`). `operationTracer()` returns the harness's own provider's tracer, otherwise asks `telemetryParent`, recursively (`:1322-1324`). `providerSpanAttributes()` falls back the same way (`:1335-1337`). The pointer is never cleared, unlike the interceptor child Set. The provider can be set late: `adoptTelemetry` (`:1313-1319`) is called by the app on loop, executor and compiler once its async telemetry setup finishes (`app/harness.ts:1681-1721`), and on executors created at runtime (`:1459-1462`). The session gets `telemetryProvider` and a separate `telemetryRuntime` passed in explicitly (`app/harness.ts:3117-3125`). Its execution runs on that runtime, a channel unrelated to `telemetryParent`.

**The same edge carries a second meaning, and that changes behaviour.** Telemetry _configuration_ goes from gateway to app as a config default: the app's own `telemetry` wins and the gateway's is copied in only when the app leaves it unset (`gateway/harness.ts:1507-1509`). Telemetry _tracer fallback_ follows the interceptor parent instead. An app that sets `telemetry: false` under a gateway with telemetry on ends up with `telemetryProvider === undefined` (`app/harness.ts:1681-1690`). Its ops, and those of its sub-harnesses that received no provider, then fall back to the **gateway's** tracer and attributes. Confidence moderate to high: the code path is direct, but I did not run it. Untested.

**Tests:** `host-door-telemetry.spec.tsx:132` (session bridges record on the app's tracer, through session → app fallback), `:153`, `:170`; the telemetry-parity specs for loop, model executor and compiler (`adoptTelemetry`); `telemetry-spine-e2e.spec.tsx`. **Untested:** the app → gateway fallback, and an app opting out under a gateway that has telemetry on.

### 2.5 Substrate parent

The positional `journal, bus, inbox` constructor arguments are "the parent's substrate" (`base-harness.ts:259-265`). An option slot can be an instance or a factory `(parent: HarnessShell) => R`, where the shell exposes the defaults plus a buffered `onClose` (`:1169-1215`). `pendingStore` resolves the same way (`:1199-1211`). The factory's `onClose` registration is how substrate closing "cascades" (`:2421-2429`, `local-event-bus.ts:248-258`). The app runs its own resolver for each session's substrate: per-call argument, then app session defaults, then the session's scope-node bus, then the app's bus (`app/harness.ts:4088-4134`). It releases them through a separate hand-written list.

Who passes what. The gateway hands each app its **own bus instance**, not a fan-in child (`gateway/harness.ts:1450-1456`, `:1522-1524`). App spine harnesses use the app's substrate unchanged (`app/harness.ts:1367-1460`). All of a session's sub-harnesses use the same resolved session substrate (`:2846-2911`). Bridges use the session's resolved substrate (`session/harness.ts:1110-1112`).

**Tests:** `base-harness-slots.spec.ts`, `create-factory.spec.ts`, `app-substrate-factory.spec.tsx`, `session-substrate-factory.spec.tsx`.

### 2.6 Bus fan-in and the scope-node tree

`LocalEventBus({ parent })` writes every event to its own ring and to the parent. Subscribers see only local events: "Fan-in writes, isolated reads" (`local-event-bus.ts:43-47`, `:700-723`). `ScopeNodeRegistry` builds a tree of these keyed by a path. A node holds a lease on its parent, so an ancestor outlives its descendants, and the last release closes the node (`scope-node-registry.ts:1-100`). The gateway owns one registry rooted at its bus (`gateway/harness.ts:618-619`) and hands it, with a per-principal path resolver, to every app on the gateway bus (`:1534-1541`). A standalone app builds one only when the adopter names `sessionNode` (`app/harness.ts:1337-1346`). The session holds its node lease and releases it on close (`:2789-2790`, `:3236`).

**This tree is keyed by identity, not by containment.** All sessions of one principal share one node, across apps (`session-scope-nodes.spec.tsx:119`). Gateway → app is the **same bus**, not a parent and child. There is no session-level bus, so a spawned worker's events do not fan into its spawner's. Spawn-tree subscriptions instead check membership by climbing the registry for each event (`app/harness.ts:3842-3855`, `gateway/wire/subscriptions-extension.ts:112`).

**Tests:** `scope-node-registry.spec.ts`; `session-scope-nodes.spec.tsx:57-217` (isolation, shared node, explicit bus wins, refcount close, executor deltas reach the session's node, extension publishes on the node); `cluster/composition-across-replicas.spec.ts`.

### 2.7 Emission target

`withEmissionBus(bus, effect)` (`emission-target.ts:26-31`) redirects every `runOperation`, `emit` and `emitDelta` inside that fiber to `bus` (`operation-runner.ts:508-514`, `base-harness.ts:1495`, `:1526`). The session wraps its execution with its own bus (`session/harness.ts:3834`). Signals emitted from detached forks (log, progress) fall back to the harness's own bus (`runtime/README.md:92`). The journal is never redirected. This is how an app-owned singleton's events reach the session's node: by the call, not by structure.

**Tests:** `session-scope-nodes.spec.tsx:179`. No test names `withEmissionBus` directly.

### 2.8 Event-scope stamp

`parentScope` is "the OWNING scope's runtime coordinates", **declared**, never worked out from `scopeId` (`base-harness.ts:318-355`). Every op resolves its scope in three layers: `parentScope`, then the ambient fiber scope, then the op's own scope; later layers win (`operation-runner.ts:315-337`). `principal` is stamped as authoritative over all three (`:489-501`). Emitters that bypass the runner call `stampScope` (`base-harness.ts:1804-1810`). `inheritScope` passes work-path and identity dimensions from the ambient op to child ops, but deliberately not `opId`, `parentOpId`, `correlationId`, `op` or `origin` (`operation-runner.ts:661-672`).

Declared at: the session (`session/harness.ts:1048`), every bridge (`session-bridges.ts:255`), the app-built elicitation and tasks (`app/harness.ts:2850`, `:2869`), MCP client, timeline-ext, completions, code, live, tool executor, and callback session (§5). **Missing** on the app-built `ResourcesHarness` (`app/harness.ts:2906-2913`), on `withKnobs`, and on `SandboxHarness`. For `withKnobs` this is a functional gap: the knobs-state channel frame is a raw `bus.append` stamped `scope: this.parentScope ?? {}` (`knobs/harness.ts:590-600`). Under `withKnobs` that scope is `{}`, so a session-scoped client subscription cannot match it. That is the same bug `parentScope` was introduced to fix. Confidence moderate to high; untested.

Two facts about a session that are **not** in `parentScope`: `spawnPath` reaches events through the execution's run input (`session/harness.ts:3650`, `:3732`, `loop-executor/harness.ts:296`, `:542`) and from there by ambient inheritance. `parentSessionId` and `appId` are declared on `EventScope` (`spec/data/events.ts:85-91`), but no production site sets them (grep `scope.*parentSessionId|appId: this`; moderate confidence). The gateway's "this turn" predicate handles a missing `appId` (`gateway/wire/session-extension.ts:88`).

A consequence of the precedence order: the ambient scope beats the static `parentScope`. A session-scoped harness called from inside another session's fiber would stamp the caller's `sessionId`. I found no production path where this happens; low confidence either way.

**Tests:** `bridge-scope-authority.spec.ts:57-84` (every bridge carries the session id, not its composed key; covers the bridge bundle only, not extension harnesses); `dispatch-scope-inheritance.spec.tsx`; `operation-runner.spec.ts`; `spawn-hardening.spec.tsx:234`, `:264` (`spawnPath` on loop and handle events).

### 2.9 Causality

- **Ambient parent op.** `runOperation` sets `parentOpId` from the ambient FiberRef `opId` when the caller gave none (`operation-runner.ts:305-313`). This chain follows the call: a session op's child can be an op on the app-shared loop.
- **Explicit across Promise boundaries.** Spawn passes `parentOpId` as data, because ambient derivation cannot cross the Promise between the parent op and `createChildSession` (`app/harness.ts:3439-3446`). Inbox envelopes carry `parentOpId` (`spec/data/inbox.ts:51`, `:88`; `base-harness.ts:2185`; cluster forwards it at `cluster-inbox.ts:317`, `:441`). `emitSignal` takes it as an argument (`base-harness.ts:1771-1791`).
- **Attribution without parentage.** The loop re-applies `tickId` to the decision step that runs after the tick op ends: "an ATTRIBUTION dimension, not a parenthood claim" (`loop-executor/harness.ts:700-715`). The code already separates "caused by" from "child of".
- **Remote trace parent.** The gateway's `remoteParent: "ignore" | "link" | "parent"` decides whether a caller's `traceparent` becomes the span parent or a span link (`gateway/harness.ts:200-207`; `operation-runner.ts:735-767`).
- **Positional op ids** (`${parentOpId}:${index}`) exist but nothing uses them yet (`positional-op-id.ts:13-16`).
- **Client.** Span parenting is passed explicitly (`client-core/observability.ts:21-30`).

**Tests:** `command-registry.spec.ts`, `ctx-run.spec.ts`, `crossing-operations.spec.ts`, `session/telemetry.spec.ts`, `provider-request.spec.ts`, among others.

### 2.10 Lifetime ownership

- **Owner per harness.** `protected readonly owner = createOwner({ runtime: Runtime.defaultRuntime, ... })` (`base-harness.ts:1135-1138`). It holds command runs, stream runs, detached forks, `ctx.log`, inbox registration and every `onClose`. `close()` runs the subclass `teardown`, detaches from the interceptor parent and the inbox, then calls `owner.close()` (`:2470-2519`). **Owners do not nest.** No owner has a parent owner, and closing a harness does not close any child harness by itself.
- **Who closes whom, by hand:**
  - The gateway closes its transports, then each app in `_apps`, then connectors (`gateway/harness.ts:1795-1830`). An app that closes itself stays in `_apps` (open curated finding).
  - The app runs its `onAppClose` handlers, extension close handlers, `disposeSession(..., "shutdown")` for each registry entry, closes compiler and loop, unregisters inherited credentials, then calls `super.close()` (`app/harness.ts:3530-3588`). It does **not** close the executors it built or a standalone credentials harness (both open curated findings), although all of them are its interceptor children.
  - `disposeSession` closes the session and, separately, the per-session tool executor (`app/harness.ts:3973-4030`, `:4016`).
  - Session `teardown` disposes lifecycle forwarders, unmounts from the compiler, and closes every bridge value that has `close()`, extension bridges included (`session/harness.ts:2262-2295`). Its `onClose` list then releases substrate, the tool bridge, the node lease, extensions, and its spawned children (`app/harness.ts:3231-3236`, `:3339-3341`; `session/harness.ts:1274`).
  - Construction failure rolls back through a `claimed` list (`app/harness.ts:2789-2970`).
- **Ownership that does not follow containment.** Detached tasks outlive their `TasksHarness` and session. Their store is app-scoped (`app/harness.ts:1550-1556`, `:2872-2876`; open curated finding asks which owner should hold them). App-shared singletons are owned by the app but serve every session. The gateway's credentials harness is owned by the gateway while apps register entries into it and remove them on close (`app/harness.ts:1404-1410`, `:3591-3600`). Scope nodes are reference-counted and shared across sessions and apps (§2.6).
- **Owner versus runtime.** The Owner runs on `Runtime.defaultRuntime`, while lifecycle ops and the execution run on telemetry runtimes. About 75 crossing sites still bypass the Owner (open curated findings). Closing a session cannot interrupt its execution.

**Tests:** `runtime/__tests__/close-teardown.spec.ts`, `tasks/close-teardown.spec.ts`, `spawn-hardening.spec.tsx:295`, `:311`, crossings `owner` specs. Untested: app-built executors staying open after `closeApp`.

### 2.11 Containment registries

`gateway._apps: Map<appId, App>` (`gateway/harness.ts:408`, set at `:1547`, cleared only at `:1822`). `app.registry: Map<sessionId, entry>` (`app/harness.ts:1065`, set at `:3360`). Entries record `parentSessionId` and the origin execution and call id (`:3346-3359`). These are the only _indexes_ of containment. Both are kept by hand and separately from the interceptor child Sets, which already list the same children. The interceptor Set is private and also holds non-session children, so it cannot replace either registry as it stands.

### 2.12 Spawn subordination

A **worker** (`spawn`) is internal and subordinate. A **conversation branch** (`fork`, `reply`, `branch`) is a peer (`session/harness.ts:2610-2665`). For a worker, the session passes `parentSessionId`, `spawnPath = [...spawnPath, self]`, and `signal = merge(constructionSignal, currentExecution.signal)`. It also passes `principal` (always inherited, not choosable), `internal`, `originExecutionId` / `originCallId`, `parentOpId`, and the default agent (`:2658-2694`). It adds the child to `_children` (`:2702`), and the child's first send acts as the current turn's identity (`:2708-2711`). The child is disposed when the parent closes and when the parent's construction signal aborts (`:1263-1286`, `:2851-2865`). The app walks the same edge from the registry side for `abortSubtree`, `abortExecutionTree`, `sessionTreeContains` and `liveSubtree` (`app/harness.ts:3755-3895`). The depth limit is `maxSpawnDepth` (`session/harness.ts:2635-2640`).

**The spawn parent is not the containment parent for anything else.** The child is built by the app's `buildSession` like any session. Its interceptor parent is the app (`app/harness.ts:3134`). Its telemetry, config defaults and substrate come from the app. Its bus is the app's bus or its principal's node (§2.6). The parent's `createSession({ hooks })` and `session.use()` do **not** reach it: the child input has no hooks field (`session/harness.ts:2666-2694`). Whether that is intended is not recorded; untested.

The same edge is stored four ways: the private `_children` Set on the session, the app registry's `parentSessionId`, `spawnPath` on the durable record, and `spawnPath` on event scopes. The app reads the registry on purpose because "a descendant whose intermediate ancestor has since been evicted" is still found (`app/harness.ts:3872-3876`). A paged-out ancestor still breaks the upward climb (`spec/protocol/app-harness.ts:779-781`).

**Tests:** `spawn-hardening.spec.tsx:170-311`, `cascading-abort.spec.tsx`, `session-tree-subscription-e2e.spec.ts`, `progress-fan-in-e2e.spec.ts`.

### 2.13 Branch derivation

`from` is "the durable branch edge" and "mints no subordination — a fork outlives what it forked from" (`app/harness.ts:3207-3210`). An inherited branch takes a snapshot first as a flush barrier, and the child's genesis copies durable state up to the anchor (`session/harness.ts:2598-2643`). It is a snapshot: later changes to the source do not reach the child.

### 2.14 Escalation chain

A blocked task asks its owning session (`record.scope.sessionId`, taken from the task record, not the harness: `tasks/harness.ts:612-636`). Each session either answers through a registered interceptor or forwards one hop to `parentSessionId`. The root answers with its real client elicitation (`escalation-protocol.ts:1-47`). This is a chain of responsibility over nested `inbox.ask`. It follows **spawn**, not construction (`app` is never asked).

**Tests:** `session/escalation.spec.ts:155-532`, `tasks/escalation.spec.ts`, `tasks/child-elicit.spec.ts`, `app/tasks-elicit.spec.tsx`.

### 2.15 Authorization owner (principal)

`principal` is construction-bound and stamped authoritatively on every event (`operation-runner.ts:489-501`). It is passed to each per-session harness by hand (`app/harness.ts:2853`, `:2864`, `:2912`, `:3036`, `:3159`), always inherited by spawned workers (`session/harness.ts:2672-2674`), persisted on the record, and read by authorizers as `target.principal` / `targetOwner` (`gateway/authorizers.ts:18-25`). It also chooses the scope node (§2.6). "Owner" here means "acts on behalf of", which has nothing to do with the lifetime Owner of §2.10.

### 2.16 Value layering

- **Knobs `parentLayer`** reads through: `get` and `has` fall through to the parent when the harness has no value of its own (`knobs/harness.ts:364-371`). Writes and checkpoints touch only the harness's own layer. `list()` is cached and is not invalidated when the parent changes (`:373-376`, `:385-399`). The comment says the name was chosen to keep it apart from the harness hierarchy (`:195-204`). In production it is always `undefined` (`session-bridges.ts:271-282`, `knobs/extension.ts:61-68`). Tests: `knobs/harness.spec.ts:307-385`.
- **Gates `parent`** works the same way, and its tick-end evaluation recurses up the layers (`gates/controller.ts:154-182`, `:429-445`, `:502-536`). It is always `undefined` in production (`session-bridges.ts:363-372`). Tests: `gates/controller.spec.ts:254`.
- **Config default chains**, written by hand, not built on `mergeLayered`:
  - gateway → app: model / images / embeddings defaults, the telemetry setting, the tool list (`gatewayTools` concatenated), cascaded extensions, substrate instances, scope-node registry and resolver, and the credentials **instance** (`gateway/harness.ts:1458-1541`).
  - app → session: `mergeSessionDefaults` folds shorthand into longhand once (`app/harness.ts:4342-4380`), then `buildSession` applies per-call over app over shorthand, field by field (`:3087-3200`).
  - session → worker: §2.12.
- **`mergeLayered`** says it is for "gateway → app → session → per-call config" (`utils/merge-layered.ts:18-23`). In production it is used only to lay each harness's journaling policy over the **global** default (`app/harness.ts:1310`, `session/harness.ts:1069`, `gateway/harness.ts:588`, `live/harness.ts:183`, `timeline/harness.ts:404`, `code/harness.ts:85`). Journaling policy is never inherited from a parent.
- **Tool registration** is resolved by binding rank (session > send > app or app-level extension > gateway > runtime), not by insertion or tree order (`app/harness.ts:2984-3030`).
- **Namespace map.** Each session starts from a **snapshot** of the app's extension bridges (`new Map(this.extensionBridges)`, `app/harness.ts:2926`). Session `registerNamespace` shadows an entry and restores it on unsubscribe (`:1874-1884`). A namespace registered on the app after a session exists does not reach that session.

### 2.17 Dependency provision

Installers are the injection points. The app installer (`app/harness.ts:1723-1810`), session installer (`:1830-1960`) and gateway installer (`gateway/harness.ts:829-890`) hand down substrate, the `interceptors` handle (the snapshot and the live parent from §2.2), `onClose`, `registerNamespace` / `getNamespace`, and `subscribeBus`. **`provideToolCtx` does not shadow.** It is claim-once and throws `ToolCtxSlotTakenError` on a duplicate (`app/tool-ctx-providers.ts:6-16`). Providers are resolved per dispatch against the caller's `RuntimeContext` (`tool-executor/harness.ts:337-343`) and passed to the compiler mount for handlers in the tree (`session/harness.ts:301-302`, `:1346`). Late binding is the documented rule for host bridges that are built after installs run (`app/harness.ts:3238-3283`, the `RunnerBindable` bind at `:3293-3335`).

### 2.18 Hosting a shared singleton

One compiler per app; the session mounts as `mount:<sessionId>` and unmounts at teardown (`session/harness.ts:1237`, `:2271`; `compiler/harness/base-compiler-harness.ts:120`). Lifecycle forwarders are registered on the **app-shared loop's own chain**. Each forwarder filters by mount id, session id or dispatch context, and is disposed when the session closes (`lifecycle-projection.ts:50-59`, `session/harness.ts:2268`). One app-scoped task store and executor registry serve every session's `TasksHarness`, keyed by `scope.sessionId` (`app/harness.ts:1550-1556`). In this pattern the host is constructed by the app, and each tenant's lifetime is its session's.

### 2.19 Abort-signal propagation

App `signal` → each session's construction signal; a per-call signal overrides it (`app/harness.ts:3137-3142`). For a worker, the parent's construction signal is merged with the current execution's signal (`session/harness.ts:2662`). The merge returns no disposer, so one listener is left on the long-lived signal per spawn (`TODO(spawn-signal-listener-lifetime)`, `:2648-2655`). This is supervision of **work**, and it follows execution: a worker spawned during turn N is cancelled when turn N is cancelled. Disposal (§2.12) follows the session's lifetime instead.

### 2.20 Inbox addressing

`address = ${surface}:${scopeId}` (`base-harness.ts:1148`). `scopeId` is a composed work key such as `<sessionId>:knobs`, which must never be split back apart (`:327-345`, `:507-511`). The namespace is flat, and `LocalInbox` refuses to compose with a parent: "fan-in to a parent would misroute messages across tenants" (`local-inbox.ts:116-121`). Each harness has its own request/response registry; its pending store resolves like any substrate slot (`base-harness.ts:1199-1222`). Inbox handler fibers are not owned by any harness (open curated finding).

### 2.21 Client and cluster (checked, nothing new)

- **Client.** The client owns its transport and runs extension `onClose` handlers newest first (`client-core/client.ts:715-735`). Request middleware is a flat pipeline (`pipeline.ts:1-30`). Span parenting is explicit. No harness-like hierarchy. Moderate confidence: not checked file by file.
- **Cluster.** The bus and inbox wrappers are decorators around the local substrate (`cluster/wrappers/cluster-event-bus.ts`), not parents. `ClusterParent` is the cluster's version of the substrate shell. `ownerOf(address)` (`cluster/cluster.ts:69`) is placement ownership, a fourth meaning of "owner".

---

## 3. Analysis

### 3.1 Where the relationships coincide and where they split

For each pair of objects, the parent in each column:

| Pair                                                                | Interceptor parent  | Telemetry fallback          | Lifetime (who closes)                            | Registry                       | Config source             | Bus                                                    | Event scope                                                | Spawn / escalation        | Principal          |
| ------------------------------------------------------------------- | ------------------- | --------------------------- | ------------------------------------------------ | ------------------------------ | ------------------------- | ------------------------------------------------------ | ---------------------------------------------------------- | ------------------------- | ------------------ |
| gateway → app                                                       | gateway             | gateway                     | gateway                                          | `_apps`                        | gateway (defaults)        | **same instance**                                      | none (no `appId` stamped)                                  | none                      | none               |
| app → session                                                       | app                 | app                         | app (`disposeSession`)                           | `app.registry`                 | app                       | app bus or principal node (fans into app/gateway root) | self (`parentScope`)                                       | none                      | from input         |
| app → loop / executors / compiler                                   | app                 | app (late `adoptTelemetry`) | app closes loop + compiler **only**              | none                           | app                       | app bus; per call: session's                           | none static; per call: session's                           | none                      | none               |
| session → bridges (timeline, knobs, state, gates)                   | session             | session → app               | session (bridge loop)                            | none                           | app→session definitions   | session substrate                                      | session                                                    | none                      | session's          |
| session → app-built elicitation / tasks / resources / tool executor | **app**             | **app**                     | session (bridges) / app (tool executor)          | none                           | app                       | session substrate                                      | session (resources: **none**)                              | tasks escalate to session | session's          |
| session → extension harnesses                                       | **app** or **none** | **app** or **none**         | session (installer `onClose` and/or bridge loop) | namespace map                  | extension options         | session substrate                                      | session if declared by hand (withKnobs, sandbox: **none**) | none                      | rarely passed      |
| session → spawned worker                                            | **app**             | **app**                     | **parent session** (`_children`)                 | app registry `parentSessionId` | **app** + spawn overrides | app bus or principal node (no session level)           | child's own; `spawnPath` via run input                     | **parent session**        | **parent session** |
| session → branch                                                    | app                 | app                         | app                                              | app registry, no parent        | app                       | same rules                                             | own                                                        | none (peer)               | from input         |

**Where they coincide (high confidence).** Gateway → app, app → session and session → bridges agree on interceptor parent, telemetry fallback, closer and config source. For these, one containment edge already describes reality, apart from the bus (§2.6) and the stamp details.

**Where they genuinely split (high confidence):**

1. **Spawned worker.** Interceptors, telemetry and config come from the app. Lifetime, abort, escalation, principal and lineage come from the spawning session. Bus membership follows neither.
2. **App-built per-session sub-harnesses.** They are part of the session by scope, substrate and lifetime, and of the app by interceptors and telemetry.
3. **Extension harnesses.** Each install site decides for itself. Some are app-parented, some have no parent, `parentScope` is declared by hand or missing, and lifetime goes through one or two close paths.
4. **App-shared singletons.** Constructed by the app, but their relation to a session is dynamic: call-scoped middleware, emission target, ambient scope, a mount, filtered forwarders. No structural edge to a session can exist, because one instance serves all sessions.
5. **Bus topology.** Keyed by principal and tenant, crosses apps, and is the gateway bus itself above the apps. It is never the containment tree.
6. **Credentials under a gateway.** The instance belongs to the gateway (interceptors, lifetime); entries are added and removed by apps.

### 3.2 One field, two meanings; one meaning, two implementations

**One field, two meanings:**

- `interceptorParent` is also the telemetry fallback (`base-harness.ts:1157`). Telemetry configuration flows along a different chain (gateway → app as a config default), so an app's opt-out is not respected for tracer fallback (§2.4). Leaving the interceptor cascade (withKnobs, sandbox, MCP client) also silently drops span export, because there is no tracer to fall back to.
- Session installer `hook()`: registered on the app, removed with the session (§2.2). It is meant to be session-scoped but reaches everything the app reaches.
- `inheritedCredentials`: named as inheritance, but it is a shared instance.
- `mergeLayered`: its doc describes the containment config cascade; it is used only for journaling policy over a global default.

**One meaning, two or more implementations:**

- Structural interceptor inheritance: snapshot plus live pointer. The snapshot carries information the live parent lacks (session hooks for app-parented sub-harnesses), so the two are not interchangeable where the parent is the app.
- "This harness belongs to session S": `parentScope` (static, declared, missing at three sites), the ambient scope (dynamic, wins), the emission target (dynamic, bus), the scope node (topology), and the app registry (index).
- The spawn tree: `_children`, registry `parentSessionId`, record `spawnPath`, event `spawnPath`.
- Closing: the Owner, the factory `onClose` buffer, `resolveSessionSubstrate`'s list, `claimed`, `releaseExtensions`, extension and app close handler arrays, the duck-typed bridge close loop, `disposeSession`'s separate tool-executor close. The open curated finding counts five or more parallel lists.
- Value fallback: knobs `parentLayer` and gates `parent`, both dormant, both read-through, written separately.

**"Parent" alone has nine meanings in production code:** interceptor parent, telemetry parent, substrate shell parent, bus upstream, scope-node parent, knob/gate value layer, spawn parent session, escalation parent, causal parent op / trace parent. **"Owner" has four:** lifetime Owner, principal owner, owning session of a task, cluster placement owner. **"Scope" has six:** `EventScope` coordinates, `scopeId` work key, scope node, Effect `Scope`, tool binding scope, authorization scope.

### 3.3 Taxonomy of the distinct relationship kinds

Each kind below differs from the others in at least one required property: what it relates, when it is set, whether it can change, or which way it propagates.

| Kind                       | Name in the literature                       | Required semantics                                                                                                                                                                                          | Implemented today by                                                                                                                   |
| -------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Containment**            | lexical scope / composition tree             | Static, one parent, set at construction, never changes. Answers "which unit is this part of". Carries policy inherited at build time: interceptors, telemetry defaults, config defaults, scope coordinates. | `interceptorParent`, `telemetryParent`, `parentScope`, config default chains (§2.2, §2.4, §2.8, §2.16), and partly the substrate shell |
| **Ownership / lifetime**   | structured concurrency, RAII, resource scope | One owner. The owner outlives what it owns. Release happens in reverse order on close. Can differ from containment (detached tasks, shared singletons, shared credentials, reference-counted nodes).        | `Owner` per harness (not nested), hand-written close lists, `_children`, registries, node leases (§2.10)                               |
| **Supervision of work**    | supervision tree / cancellation propagation  | Follows the _execution_ that started the work, not the object that holds it.                                                                                                                                | Merged `AbortSignal`s, `abortSubtree`, `abortExecutionTree` (§2.12, §2.19)                                                             |
| **Dynamic extent**         | dynamic scoping, Reader / FiberRef           | Follows the call, per operation, reaches construction siblings and shared singletons, gone when the call ends.                                                                                              | Call-scoped middleware, emission target, ambient `RuntimeContext` scope (§2.3, §2.7, §2.8)                                             |
| **Causality**              | happens-before, provenance, span parentage   | Per op, crosses every structural boundary, keeps "caused by" (attribution) apart from "child of".                                                                                                           | `parentOpId`, `tickId` re-annotation, `traceparent`/`traceLink`, envelope `parentOpId` (§2.9)                                          |
| **Event propagation**      | publish/subscribe topology, fan-in tree      | Writes go up, reads stay local, keyed by tenant and principal, reference-counted, shared across containers.                                                                                                 | `LocalEventBus.parent`, `ScopeNodeRegistry` (§2.6)                                                                                     |
| **Value fallback**         | prototype chain, cascading configuration     | A layer reads through to a fallback layer and writes only to itself. Either read-through (live) or merged once (snapshot).                                                                                  | Knobs `parentLayer`, gates `parent`, `sessionDefaults`, gateway defaults, tool binding rank, namespace map overlay (§2.16)             |
| **Dependency provision**   | dependency injection / service locator       | The host offers capabilities to what it hosts. Slots are claimed once or shadowed. Late binding is allowed.                                                                                                 | Installer handles, `provideToolCtx`, `registerNamespace`, substrate shell (§2.17, §2.5)                                                |
| **Delegation of requests** | chain of responsibility                      | An unanswered request goes up one hop at a time until something answers it.                                                                                                                                 | Escalation over `inbox.ask` to `parentSessionId` (§2.14)                                                                               |
| **Acting identity**        | principal / ownership for access control     | The identity an object acts for. Passed down at spawn. Stamped as authoritative.                                                                                                                            | `principal` (§2.15)                                                                                                                    |
| **Data derivation**        | provenance / copy-on-branch                  | Durable. A copy taken at the anchor. No ongoing link.                                                                                                                                                       | `from` (§2.13)                                                                                                                         |
| **Multi-tenant hosting**   | multiplexing by key                          | One host instance, many keyed tenants, each tenant's lifetime its own.                                                                                                                                      | Compiler mounts, filtered loop forwarders, app task store (§2.18)                                                                      |
| **Naming**                 | flat address namespace                       | No hierarchy by design.                                                                                                                                                                                     | Inbox addresses, composed `scopeId` (§2.20)                                                                                            |

---

## 4. What this means for the proposed `parent` edge

### 4.1 What a containment `parent` could safely replace

Confidence high, on the condition stated in each item.

- **`interceptorParent` plus the snapshot**, for edges where the snapshot equals the parent's own resolved set: gateway → app, gateway children, app → spine, app → session, session → bridges. Seeding by reading the parent's set at attach time removes the double mechanism.
- **The app-parented per-session sub-harnesses and extension harnesses**, _only if_ they are re-parented to the session. Then `createSession({ hooks })` registered on the session reaches them through the edge and the snapshot is no longer needed. If they stay app-parented, the per-session snapshot must stay, because the information exists nowhere else.
- **Telemetry fallback**, only if the intended rule is "tracer follows containment". Today the _config_ rule for telemetry is an app override over a gateway default, which this would contradict for apps that opt out (§2.4).
- **`parentScope`** could be computed as "the nearest session ancestor's id", _if_ every session-owned harness has the session as parent. Today three sites are missing it and the app-parented sub-harnesses could not compute it. Moderate confidence: a computed coordinate is still the single source the `parentScope` comment asks for, but this changes where the fact is declared.

### 4.2 What it must not absorb

Confidence high: each one relates different objects, or changes at a different time, from containment.

- **The bus upstream.** It follows principal and tenant, the gateway and its apps share one instance, and nodes are shared and reference-counted. `LocalEventBus.parent` is a different graph between different objects (buses, not harnesses).
- **Spawn subordination, escalation and principal passing.** For a worker these point at the spawning session, while containment (interceptors, telemetry, config) points at the app.
- **Dynamic extent and causality.** These follow the call, not the tree, and they are the only reach into shared singletons and swapped executors.
- **Value fallback** (knobs and gates layers, config defaults, tool ranks). This is a fallback between layers, often between objects of different scopes; the knobs code names it `parentLayer` to keep it apart.
- **Lifetime ownership, unless decided explicitly.** `BaseHarness.close()` does not close child harnesses today. An adopter-supplied instance is explicitly not closed by its host (`gateway/harness.ts:691-695`). Detached tasks, shared credentials, scope nodes and app singletons all have owners that differ from the containment parent, or are shared. If `parent` implies "closes its children", each of those needs an exception.
- **Supervision of work.** Cancellation follows the execution; disposal follows the session.

### 4.3 Open decisions for Ryan

1. **A spawned worker's containment parent.** Should it be the spawning session, so the parent's `createSession({ hooks })` and `session.use()` reach the worker, or the app, as today? Lifetime, abort, escalation, principal and lineage already point at the session. Interceptors, telemetry and config point at the app. Nothing records which was intended, and nothing tests it.
2. **Parent of per-session sub-harnesses** (elicitation, tasks, resources, tool executor, and every extension harness): the session or the app? This decides whether the per-session snapshot can go and whether `session.use()` covers them.
3. **Session-scoped `installer.hook()`.** Should it register on the session (which means building the session before extensions install), or stay on the app with a session filter? Today it reaches sibling sessions.
4. **Telemetry.** Should tracer fallback follow containment, or follow the same rule as the telemetry config (the app's choice beats the gateway default)? Today the two disagree.
5. **Does `parent` mean "closes its children"?** If yes: what about adopter instances, detached tasks (which owner holds them), shared credentials, app singletons, and the executors the app currently fails to close? If no, ownership stays a separate edge, and the hand-written close lists remain to be folded into the Owner on their own track.
6. **Cascade at the edge or opt-in per install site.** Today joining the cascade is opt-in, and four install sites miss it. A required `parent` constructor argument, or an installer that builds the harness, would make leaving out the cascade impossible to write. That is a change to how construction works, not only a rename.
7. **Late attach.** `interceptorParent` is constructor-only, but app telemetry is attached late. Can the edge be set after construction for adopter-built harnesses (factory or instance slots), or do instance slots stay outside the tree?
8. **`parentScope`.** Computed from the tree, or still declared? If declared, should the installer supply it so extensions stop writing it by hand?
9. **Naming.** Keep "parent" for containment only and rename the other uses (bus `upstream`, `parentLayer`/`fallback`, `spawner`, `escalationTarget`, `causedBy`)? The code already does this in places (`parentLayer`, "attribution, not parenthood").

---

## 5. Appendix: file:line evidence

**BaseHarness** (`packages/runtime/src/substrate/base-harness.ts`)

- `:249-265` HarnessShell, "parent-provided substrate"
- `:318-355` `parentScope` contract (declared, never derived)
- `:420`, `:434` `inheritedInterceptors`, `interceptorParent`
- `:452-466` `inheritedFrom(handle)`
- `:561-594` `telemetryParent`, `inherited`, `interceptorChildren`, detach thunk
- `:635-670` `runDetached`, `reportFailure` through the Owner
- `:714-807` `registerOwn` push, chunk carriers, attach/accept/remove
- `:847-851` `resolvedInterceptors()` = inherited + own
- `:1135-1138` Owner on `Runtime.defaultRuntime`
- `:1153-1167` `parentScope`, telemetry fields, `telemetryParent = interceptorParent`, seed + attach
- `:1169-1222` substrate slot resolution, buffered `onClose`
- `:1236-1254` operation runner gets `parentScope`, interceptor closure, tracer closure
- `:1313-1337` `adoptTelemetry`, tracer/attribute fallback
- `:1804-1810` `stampScope`
- `:2421-2429` `onClose` = `owner.defer`; substrate-close cascade by factories
- `:2470-2519` `close()` order; no child close

**Operation runner / middleware / emission** (`packages/runtime/src/substrate/`)

- `operation-runner.ts:305-337` ambient `parentOpId`; scope layering parentScope < ambient < own
- `operation-runner.ts:385-397` call-scoped middleware outermost of structural
- `operation-runner.ts:489-501` principal stamped authoritatively
- `operation-runner.ts:661-672` keys never inherited
- `operation-runner.ts:735-767` `traceparent` vs `traceLink`
- `middleware.ts:828-855` `CallMiddlewareRef`, `withCallMiddleware`
- `emission-target.ts:17-31`
- `positional-op-id.ts:13-16` (unused yet)
- `local-event-bus.ts:43-47`, `:248-270`, `:700-723` fan-in, factory, upstream append
- `scope-node-registry.ts:1-100` lease tree
- `local-inbox.ts:116-121` "Inbox does NOT compose with a parent inbox"
- `escalation-protocol.ts:1-47`
- `runtime/README.md:92`, `:453-463`

**App** (`packages/app/src/harness.ts`)

- `:865-873` `interceptorParent` option (gateway)
- `:912-960` live parent edge "spawn-only"
- `:1065` registry
- `:1293-1314` super options (gateway link, policy via `mergeLayered`)
- `:1337-1346` scope-node registry ownership
- `:1367-1460` spine construction, all `interceptorParent: this`
- `:1404-1410` credentials: inherited instance or own
- `:1550-1556` app-scoped task store
- `:1681-1721` telemetry provider, `adoptSpineTelemetry`
- `:1723-1810` app installer
- `:1830-1960` session installer; `:1864` interceptors handle (live parent app); `:1866-1871` `hook()` on the app
- `:2789-2790` node lease; `:2821-2826` per-session snapshot + stale TODO
- `:2836-2841` stale "No parent pointer" comment
- `:2846-2913` elicitation / tasks / resources (resources: no `parentScope`)
- `:2926` namespace map snapshot
- `:3028-3076` tool executor (factory or bundled), `interceptorParent: this`
- `:3087-3226` session construction: config chain, signal, spawn fields, `interceptorParent: this`
- `:3231-3236`, `:3339-3341` session `onClose` releases
- `:3360` registry set
- `:3380-3470` `createChildSession`
- `:3530-3588` `closeAppBody` (closes compiler + loop only)
- `:3755-3895` subtree walks, climbs
- `:3973-4030` `disposeSession`
- `:4073-4134` session node + session substrate resolver
- `:4342-4380` `mergeSessionDefaults`

**Session** (`packages/session/src/harness.ts`)

- `:588`, `:631-640` telemetry runtime, snapshot + live parent options
- `:797-811` `parentSessionId`, `spawnPath`, `_children`
- `:1041-1071` super options (`parentScope`, principal, live parent app)
- `:1110-1151` bridges with `interceptorParent: this`
- `:1237-1261` mount id, tree forwarder
- `:1263-1286` disposal of children on close and abort
- `:2262-2295` teardown, duck-typed bridge close
- `:2610-2711` branch/spawn construction, subordination, principal descent
- `:2851-2865` `disposeChildren`
- `:3650`, `:3732` `spawnPath` on run input
- `:3700-3720` call-scoped middleware per send
- `:3834` `withEmissionBus(this.bus, …)`
- `session-bridges.ts:225-257` single source of bridge options; `:271-282` knobs `parentLayer` undefined; `:363-380` gates `parent` undefined, stapled harness
- `lifecycle-projection.ts:36-59` forwarders on shared loop, filtered
- `define-session.ts:278-291` callback session's own sub-harnesses

**Gateway** (`packages/gateway/src/harness.ts`)

- `:200-207` `remoteParent`
- `:408` `_apps`; `:438`, `:618-619` scope-node registry
- `:666-675` credentials, `interceptorParent: this`
- `:680-705` connectors (instance case not closed by gateway)
- `:829-890` gateway installer
- `:1436-1547` `createAppBody`: same-bus default, tools/extensions/telemetry/model defaults, `interceptorParent: this`, inherited credentials, scope nodes
- `:1795-1830` close order
- `gateway/authorizers.ts:18-25` `targetOwner`
- `gateway/wire/session-extension.ts:80-91`, `subscriptions-extension.ts:112` predicates that climb the tree

**Extensions that leave out or include the cascade**

- Include: `timeline/extension.ts:83`, `skills/extension.ts:106`, `prompts/extension.ts:118`, `subscriptions/extension.ts:71`, `code/extension.ts:65`, `compiler/function/function-compiler.ts:113`, `compiler/define-compiler.ts:91`, `tool-executor/define-tool-executor.ts:173`, `loop-executor/define-loop.ts:114`, `compiler-react/factory.ts:72`
- Leave out: `knobs/extension.ts:61-68` (also no `parentScope`), `live/extension.ts:57-68`, `mcp/integration/with-mcp.ts:554-578`, `sandbox/harness.ts:279-292` (also no `parentScope`), `completions/extension.ts:51-69` (deliberate)

**Value layers and utilities**

- `knobs/harness.ts:28-44`, `:195-204`, `:244-251`, `:364-399`, `:590-600`
- `gates/controller.ts:154-182`, `:429-445`, `:502-536`
- `utils/merge-layered.ts:1-37` (stated purpose) vs production callers listed in §2.16
- `app/tool-ctx-providers.ts:6-16` claim-once
- `tasks/harness.ts:482-488`, `:612-636` task scope from the record, escalation address

**Spec**

- `spec/data/events.ts:84-95` `EventScope` incl. `appId`, `parentSessionId`, `spawnPath`
- `spec/data/inbox.ts:51`, `:88` envelope `parentOpId`
- `spec/protocol/app-harness.ts:750-790` climb predicates, paged-out limitation
- `spec/protocol/gateway-harness.ts:135` `RemoteParentPolicy`

**Tests cited**

- `runtime/src/__tests__/structural-middleware.spec.ts`, `definition-interceptors.spec.ts`, `scope-node-registry.spec.ts`, `base-harness-slots.spec.ts`, `create-factory.spec.ts`, `operation-runner.spec.ts`, `close-teardown.spec.ts`, `interceptor-ctx-facets.spec.ts`
- `app/src/__tests__/app-hooks-reach-session.spec.tsx`, `app-extensions.spec.ts:216`, `session-scope-nodes.spec.tsx`, `spawn-hardening.spec.tsx`, `cascading-abort.spec.tsx`, `host-door-telemetry.spec.tsx`, `telemetry-spine-e2e.spec.tsx`, `session-substrate-factory.spec.tsx`, `app-substrate-factory.spec.tsx`, `tasks-elicit.spec.tsx`
- `gateway/src/__tests__/gateway-app-live-link.spec.ts`
- `session/src/__tests__/bridge-scope-authority.spec.ts`, `dispatch-scope-inheritance.spec.tsx`, `escalation.spec.ts`
- `knobs/src/__tests__/harness.spec.ts:307-385`, `gates/src/__tests__/controller.spec.ts:254`
- `transport-in-process/src/__tests__/session-tree-subscription-e2e.spec.ts`, `progress-fan-in-e2e.spec.ts`

**Curated findings that touch these relationships** (`docs/site/atlas/curated.json`): `split-sub-harness-construction`, `interceptor-inheritance-twice`, `app-executors-unclosed`, `standalone-credentials-unclosed`, `gateway-apps-never-cleared`, `detached-tasks-after-close`, `parallel-close-lists`, `duck-typed-bridge-close`, `execution-unowned`, `two-runtimes-per-harness`, `inbox-fibers-unowned`, `run-harness-protocol-sites`, `app-session-corpse`.

**Not found in curated findings (new here):** a session-installer `hook()` reaches sibling sessions; app telemetry opt-out is not respected for tracer fallback under a gateway; `withKnobs` / `SandboxHarness` / app-built `ResourcesHarness` have no `parentScope` (the `withKnobs` state channel can't be matched); harnesses that leave out the interceptor cascade also lose span export; a parent session's hooks don't reach spawned workers; `mergeLayered`'s stated purpose is not how config is layered; stale comments at `app/harness.ts:2824-2826`, `:2836-2841`, `session/harness.ts:635-637`, `knobs/harness.ts:42-44`.
