# API grammar

The rules every adopter-facing surface follows, where today's API breaks them, and the change for each break. Design only; nothing here has landed.

Places, abbreviated in the tables:

| Code      | Place                                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| `R`       | Render ctx: function root / agentick JSX `ctx`, React `useAgentContext()` (`compiler/src/agent-context.ts`)  |
| `Rh`      | React agent hooks (`@agentick/*/react`)                                                                      |
| `H`       | Tool handler `ctx` (`spec/src/data/tool-handler.ts:99`)                                                      |
| `T`       | Tree guard / transform / observer `ctx` (`TreeHandlerCtx`, `spec/src/protocol/agent-context.ts:32`)          |
| `I`       | App/session interceptor ctx (`use` / `guard` / `hook`; `runtime/src/substrate/middleware.ts:72`)             |
| `S`       | Server session handle (`SessionHarnessProtocol`, `spec/src/protocol/session-harness.ts:959` + augmentations) |
| `A`       | App handle (`spec/src/protocol/app-harness.ts:575`)                                                          |
| `C`       | Client `client.session(id).*` (`spec/src/client/handles.ts` + `registerSessionHandleExtension`)              |
| `Cr`/`Ca` | Client React (`client-react`) / Angular (`client-angular`)                                                   |

`T` is `AgentContext` minus the provided slots, plus the provided slots, plus `OperationCtx`. Provided slots today: `state`, `sandbox`, `code`, `images`, `embeddings`, `decisions`, `skills`, `completions`, `delegation`. `elicit`, `elicitation`, `tasks`, `tools`, `resource`, `progress` and `emit` are tool-executor fields, so they reach `H` and never `T`.

## 1. Inventory

### State

| Place | Reach                                                      | Shape                                                                                              | Returns                                  | Sync                        | Semantics                                                   | Source                                                                      |
| ----- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------- | --------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------- |
| R     | `ctx.state(key, initial)`                                  | callable                                                                                           | `T`                                      | sync                        | declare (writes `initial` through a journaled `set`) + read | `state/src/augment.ts:32`, `state/src/harness.ts:235`                       |
| Rh    | `useSessionState(key, initial)`                            | hook                                                                                               | `[T, setter]`, setter `void`             | sync                        | declare + read                                              | `state/src/react/use-session-state.ts:18`                                   |
| H, T  | `ctx.state?`                                               | object: `get<T>(k)`, `set`, `update`, `delete`                                                     | `T \| undefined`; writes `Promise<void>` | read sync                   | read/write (no `has`, `list`, `subscribe`)                  | `state/src/handler-state.ts:15`                                             |
| S     | `session.state`                                            | object: `get(k)`, `has`, `list`, `set`, `update`, `delete`, `subscribe(k, fn)`, `subscribeAll(fn)` | `get` → `unknown` (the value)            | read sync                   | read/write                                                  | `state/src/handle.ts:17`                                                    |
| C     | `session.state`                                            | object: `list`, `get(k)`, `set`, `delete`, `refresh`, `subscribe(cb)`                              | `get` → `{ key, value }` (the row)       | read sync (polled snapshot) | read/write; **no `update`**                                 | `state/src/client/state-handle.ts:52`                                       |
| Cr/Ca | `useHandle(session.state)` / `fromHandle(read, subscribe)` | —                                                                                                  | rows                                     |                             |                                                             | `client-react/src/use-handle.ts:56`, `client-angular/src/from-handle.ts:11` |

### Knobs

| Place | Reach                          | Shape                                                                                        | Returns                                 | Sync                     | Semantics      | Source                                                                 |
| ----- | ------------------------------ | -------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------ | -------------- | ---------------------------------------------------------------------- |
| R     | `ctx.knob(id, initial, opts?)` | callable                                                                                     | `T`                                     | sync                     | declare + read | `knobs/src/knob.ts:32`, `knobs/src/harness.ts:323`                     |
| R     | `knobs()` / `<Knobs />`        | node                                                                                         | places section + `knob_set`             |                          | place          | `knobs/src/knobs-node.ts:14`                                           |
| Rh    | `useKnob(id, initial, opts?)`  | hook (`momentary` React-only)                                                                | `[T, setter]`, setter `void`            | sync                     | declare + read | `knobs/src/react/use-knob.ts:25`                                       |
| H, T  | —                              | **absent**                                                                                   |                                         |                          |                |                                                                        |
| S     | `session.knobs`                | object: `list`, `get(id)`, `has`, `set`, `dispatch`, `subscribe(id, fn)`, `subscribeAll(fn)` | `get` → value; `set` → `Promise<void>`  | read sync                | read/write     | `knobs/src/handle.ts:26`                                               |
| S     | `session.knob(name)`           | method → `KnobHandle<T>`: `name`, `get()`, `set(v)`, `subscribe`                             | `set` → **`void`, rejection swallowed** | sync                     | reference      | `spec/.../session-harness.ts:1289,1495`, `session/src/harness.ts:3145` |
| C     | `session.knobs`                | object: `list`, `get(id)`, `set`, `use(mw)`, `subscribe(cb)`                                 | `get` → descriptor row                  | read sync (channel fold) | read/write     | `knobs/src/client/knobs-handle.ts:51`                                  |

### Timeline / history

| Place | Reach                           | Returns                                                                                                    | Source                                       |
| ----- | ------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| R     | `ctx.history.records`           | `TimelineEntry[]`                                                                                          | `timeline/src/augment.ts:39,48`              |
| R     | `timeline(opts)` / `<Timeline>` | node (places)                                                                                              | `timeline/src/timeline-node.ts:26`           |
| Rh    | `useHistory()`                  | `{ records }`                                                                                              | `timeline/src/react/use-history.ts:7`        |
| Rh    | `useTimeline()`                 | `TimelineSnapshot` (`{ entries, version, … }`)                                                             | `timeline/src/react/use-timeline.ts:21`      |
| H     | —                               | **absent**                                                                                                 |                                              |
| T     | `ctx.history.records`           | from render                                                                                                |                                              |
| S     | `session.timeline`              | `read()` → snapshot (sync), `append(...e)`, `endTurn`, `compact`, `history(opts)` (async), `subscribe(cb)` | `timeline/src/handle.ts:31`                  |
| C     | `session.timeline`              | `list()`, `get(id)`, `history`, `loadOlder`, `view`, `seed`/`prepend`/`append`/`clear`, `subscribe`        | `timeline/src/client/timeline-handle.ts:118` |

Four names for one thing: `history`, `records`, `read().entries`, `list()`.

### Tools

| Place | Reach                                 | Returns                                                                 | Source                                        |
| ----- | ------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------- |
| R, T  | `ctx.tools`                           | `readonly ToolInfo[]` (the catalog)                                     | `spec/src/protocol/agent-context.ts:21`       |
| H     | `ctx.tools?`                          | `ToolsHandle`: `list(q)`, `get(name)` → `ToolHandle`, `has`, `dispatch` | `tool-handler.ts:223`, `tool-executor.ts:376` |
| S     | `session.tools`                       | `ToolsHandle`                                                           | `session-harness.ts:1232`                     |
| C     | `session.tools`                       | `list`, `get(name)` → `ToolInfo`, `dispatch`, `refresh`, `subscribe`    | `tool-executor/src/client/tools-handle.ts:45` |
| C     | `session.dispatch(tool, input, opts)` | second door to the same verb                                            | `spec/src/client/handles.ts`                  |

`ctx.tools` is an array in `R` and `T`, a dispatch handle in `H`.

### Model

| Place | Reach                                              | Returns                                                      | Source                                      |
| ----- | -------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------- |
| R, T  | `ctx.model`                                        | `{ provider, modelId, capabilities } \| undefined` (a value) | `spec/src/protocol/render-context.ts:80`    |
| R     | `model({ model, …settings })` / `<Model>`          | node (declares)                                              | `compiler/src/nodes.ts:89`                  |
| Rh    | `useActiveModel()`                                 | `ActiveModel \| undefined`                                   | `compiler-react/.../use-active-model.ts:25` |
| H     | `ctx.decisions?`, `ctx.images?`, `ctx.embeddings?` | executor protocols; **no `ctx.model`**                       | `model-executor/src/augment.ts:10`          |
| S     | `session.model`                                    | `{ current, setModel(src): Promise, use(mw) }`               | `session/src/model-facade.ts:38`            |
| S     | `session.modelInfo()`                              | `ModelInfoResult \| undefined`, sync                         | `session-harness.ts:1220`                   |
| A     | `app.modelInfo(provider, modelId)`                 | `ModelFacts`, sync                                           | `app-harness.ts`                            |
| C     | `session.modelInfo()`                              | `Promise<SessionModelInfoResult>`                            | `spec/src/client/handles.ts:333`            |

Five names: `model`, `activeModel`, `current`, `modelInfo`, `setModel`.

### Tasks

| Place | Reach           | Shape                                                                                                                         | Source                                        |
| ----- | --------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| R, T  | —               | absent (correct: render can't spawn; `T` should have it)                                                                      |                                               |
| H     | `ctx.tasks?`    | `TasksHarnessProtocol`: `submit`, `get(id)` → `TaskInfo`, `list`, `result`, `cancel(id, reason?)`, `status(id)`, `events(id)` | `tool-handler.ts:198`, `tasks-harness.ts:468` |
| S     | `session.tasks` | same protocol, raw (`id`, `address`, `ready`, `close` exposed)                                                                | `tasks/src/augment.ts:45`                     |
| C     | `session.tasks` | `list`, `get(id)` → `TaskView`, `cancel(id, reason?)`, `subscribe`                                                            | `tasks/src/client/tasks-handle.ts:64`         |

### Elicitation

| Place | Reach                                   | Shape                                                                                                                    | Source                                      |
| ----- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| H     | `ctx.elicit?`                           | sugar: `text`, `select`, `confirm`, `form`, `try*`, …                                                                    | `tool-handler.ts:182`, `elicit-api.ts:137`  |
| H     | `ctx.elicitation?`                      | raw protocol: `elicit(request)`, `respond`, `close`                                                                      | `tool-handler.ts:193`                       |
| T     | —                                       | absent                                                                                                                   |                                             |
| S     | `session.elicit`, `session.elicitation` | sugar + raw; answering = `elicitation.respond(corrId)` with the id fished from `channel("elicitation").onRequest` (B-33) | `elicitation/src/augment.ts:48,59`          |
| C     | `session.elicitations`                  | `list`, `get(corrId)`, `respond(corrId, body)`, `subscribe`                                                              | `elicitation/src/client/elicitations.ts:90` |

### Resources, prompts, skills, completions

| Capability  | R                  | H                                           | S                                                                                                                                                                       | C                                                                                                      |
| ----------- | ------------------ | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| resources   | `resources()` node | **`ctx.resource?`** (singular)              | `session.resources` (raw protocol: `register`, `list(cursor)` async, `read`, `snapshot`)                                                                                | `list`, `get(uri)`, `read`, `listTemplates`, `refresh` (`resources/src/client/resources-handle.ts:51`) |
| prompts     | —                  | absent                                      | `session.prompts?`: `get`/`has`/`list` sync, `register` → `Promise<PromptDeclaration>`, `update`, `remove`, `invoke`, `render`, `complete` (`prompts/src/handle.ts:22`) | same verbs, `register` → `Promise<void>` (`prompts/src/client/prompts-handle.ts:60`)                   |
| skills      | —                  | `ctx.skills?` = `Skills` (the raw protocol) | `session.skills?` = `SkillsHandle`; `search` **sync** (`skills/src/handle.ts:89`)                                                                                       | `search` **async**, `register` → `void` (`skills/src/client/skills-handle.ts:56`)                      |
| completions | —                  | `ctx.completions?`                          | `session.completions?`                                                                                                                                                  | wire verb                                                                                              |

### Gates / loop

| Place | Reach                            | Shape                                                                                                                                                     | Source                                |
| ----- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| R     | `ctx.loop`                       | `LoopBridge`                                                                                                                                              | `agent-context.ts:17`                 |
| R     | — (function root / agentick JSX) | **no gate declaration**; `gate(opts)` is an identity descriptor factory                                                                                   | `gates/src/descriptor.ts:152`         |
| Rh    | `useGate(name, descriptor)`      | `{ value, active, deferred, engaged, clear(): void, defer(): void, element }`                                                                             | `gates/src/react/use-gate.ts:77`      |
| S     | `session.gates`                  | `register`, `get(name)` → **`GateHandle`**, `has`, `list` → `GateInfo[]`, `clear(name)`, `subscribe(name, fn)`, `subscribeAll`; **no `defer`/`override`** | `gates/src/controller.ts:786`         |
| S     | `session.gate(name)`             | `GateHandle \| undefined`: `clear()`, `defer()`, `override(value, reason?)`                                                                               | `gates/src/controller.ts:208`         |
| C     | `session.gates`                  | `list`, `get` → `GateInfo`, `clear(name)`, `defer(name, reason?)`, `override(name, value, reason)` (**reason required**)                                  | `gates/src/client/gates-handle.ts:46` |

### Channels

| Place | Reach                                                                     | Shape                                                                                                 | Source                                                               |
| ----- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| H     | `ctx.emit({ name: "session:channel:x", payload })`                        | `void`; **publishes nowhere**: no layer supplies `channelPublisher`, seeds end at `void channelEmits` | `tool-handler.ts:108`, `tool-executor/src/harness.ts:1094,1637`      |
| S     | `session.channel(name)`                                                   | `{ name, publish(p): Promise, subscribe(fn(payload, meta)), request, onRequest }`                     | `session-harness.ts:1240,1436`                                       |
| C     | `session.publish(channel, payload)`, `session.channelView(channel, cfg?)` | two methods on the session; view has `get()`, `subscribe(fn(state))`, `onChange(fn(frame))`           | `spec/src/client/handles.ts:73,295`, `spec/src/client/channel.ts:61` |

Knowify wrote an `AppExtension` that captures `app.getSession` so `notify_user` can reach `session.channel(...)`, because `ctx.emit` is dead (`nx-knowify/libs/ernesto-v2/src/apps/ernesto/tools/notify-user.ts:13`, `TODO(ctx-emit)`).

### Sandbox, decisions, delegation, code

Handler-only optional slots: `ctx.sandbox?.get(id)` (`sandbox/src/augment.ts:44`), `ctx.decisions?.decide(input)`, `ctx.delegation?.spawn/fork` (`session/src/tools/delegation/augment.ts:11`), `ctx.code?.execute`. React `useSandbox()`. All reach `T` as provided slots. Consistent with each other; the break is typing (see B-12).

### Telemetry

| Place   | Reach                                                                                                 |
| ------- | ----------------------------------------------------------------------------------------------------- |
| R       | none                                                                                                  |
| H, T, I | `ctx.log` (callable object), `ctx.trace(name, fn)`, `ctx.metrics`, `ctx.run`, `ctx.progress` (H only) |
| A       | `app.events(query)` → `AsyncIterable`                                                                 |
| C       | `session.onLog(fn)`, `session.onProgress(fn)`, `session.treeEvents(q)`                                |

Consistent (`on*` for event feeds). No break.

### Session / app lifecycle and lookup

| Verb              | A                                                                       | S               | C                                     |
| ----------------- | ----------------------------------------------------------------------- | --------------- | ------------------------------------- |
| look up a session | `app.getSession(id)` (resident only), `app.resumeSession(id)`           | —               | `client.session(id)` (open-or-create) |
| list              | `app.listSessions(q)`, `app.pageSessions(q, p)`                         | —               | via app handle                        |
| end               | `app.closeSession(id)`, `app.destroySession(id)`                        | `session.end()` | `session.end()`                       |
| app teardown      | `app.closeApp()` **and** `app.close()` (`app/src/harness.ts:2428,2464`) |                 |                                       |

`session.close()` → `session.end()` was decided 2026-09-28 (DECISIONS, use-chat Q8) and landed 2026-09-29, with the wire verb `session/close` → `session/end`.

### UI bindings

| Need                | Cr                                           | Ca                                                                                     |
| ------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------- |
| a client            | `useClient()`                                | `AGENTICK_CLIENT` token (`Promise<Client>`)                                            |
| a session           | `useSession({ app, sessionId })`             | **none**                                                                               |
| a collection handle | `useHandle(handle)` → rows                   | **`fromHandle(read, subscribe)`** → `{ value: Signal, release }`, caller owns lifetime |
| a single value      | `useValue(source)` (`get()` or `snapshot()`) | `injectValue(source)` (`get()` only)                                                   |
| a filtered view     | `useView(handle, opts)`                      | **none**                                                                               |
| chat                | `useChat(opts)`                              | `injectChat(() => opts)`                                                               |
| connection          | **none**                                     | `injectConnection()`                                                                   |

## 2. Breaks, ranked by how often an adopter hits them

Rank weighs frequency of the call in docs, examples and Knowify (counts from `rg` over `website/docs`, `docs/site`, `example`, package READMEs; package `src`; Knowify `libs`+`apps`) against how silent the failure is.

| #    | Break                                                                                                                                                                                                                                                                                                                                                              | Failure mode                                                                       | Hit rate                                 |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ---------------------------------------- |
| B-1  | **`ctx.emit` publishes nowhere.** Typed, documented, silently dropped.                                                                                                                                                                                                                                                                                             | silent; Knowify built a workaround extension                                       | high (every "notify the UI from a tool") |
| B-2  | **`ctx.state` flips type by place.** Callable reader in `R`; `{ get, set, update, delete }` in `H` and `T` (the shadow rule). `ctx.state("plan", "Free")` in a guard throws "not a function"; `ctx.state.get` in render is `undefined`.                                                                                                                            | runtime `TypeError`                                                                | high                                     |
| B-3  | **Knobs have no handler slot.** A tool that flips a knob has no `ctx.knobs`; the options are `ctx.tools.dispatch("knob_set")` or capturing the session. `knob_set` itself still captures through `use()` (B-21).                                                                                                                                                   | forces session capture / cross-session bug class                                   | high                                     |
| B-4  | **`get` returns three things.** Server `state.get`/`knobs.get` → the value; client `state.get`/`knobs.get` → the row; `gates.get`/`tools.get` (server) → a live handle; `tasks.get`/`skills.get` → a record; `ChannelView.get()`/`KnobHandle.get()` take no id and return the current value. A-14 in the ledger.                                                   | wrong-shape value, often `unknown`-typed so tsc doesn't catch it                   | high                                     |
| B-5  | **Same noun, different type across places.** `ctx.tools`: array (`R`,`T`) vs handle (`H`). `ctx.model`: info value (`R`) vs `session.model`: selection handle. `ctx.skills`: raw protocol vs `session.skills`: curated handle. `session.tasks`/`session.resources`/`session.elicitation`: raw protocols with `id`/`address`/`ready`/`close` exposed.               | runtime `TypeError` / wrong autocomplete                                           | high                                     |
| B-6  | **Different noun, same capability.** `ctx.resource` / `session.resources`; `ctx.history` / `session.timeline` / `useTimeline`; `ctx.elicitation` + `ctx.elicit` + `session.elicitation` + `session.elicit` + client `elicitations`; `activeModel` / `model` / `modelInfo`; `session.channel(n).publish` / client `session.publish(n, p)` / `ctx.emit`. N-09, N-20. | "which one?" — docs lookup every time                                              | high                                     |
| B-7  | **Write verbs disagree on sync/async and error channel.** `session.knobs.set` → `Promise`; `session.knob(n).set` → `void`, rejection swallowed (`session/src/harness.ts:3162`); React setters → `void`; `useGate().clear` → `void`; `GateHandle.clear` → `Promise`.                                                                                                | lost errors (guard vetoes, store failures vanish)                                  | medium                                   |
| B-8  | **Subscribe has three shapes.** Server `subscribe(key, fn)` + `subscribeAll(fn)`; client `subscribe(cb)` (zero-arg store contract); `ChannelView.subscribe(fn(state))`; `ChannelHandle.subscribe(fn(payload, meta))`.                                                                                                                                              | wrong arity passes typecheck when `fn` ignores args; binding code differs per side | medium                                   |
| B-9  | **Gates: React-only declaration; verbs split across two objects.** No `ctx.gate`/`gates()` for function roots or agentick JSX (violates "capability lives in the framework"). Server `defer`/`override` live only on `session.gate(n)`; client has them on the collection; `override` reason optional on server, required on client.                               | parity failure; function roots can't gate                                          | medium                                   |
| B-10 | **Positional vs object args by package.** `state`/`knobs`: both. `gates`, `tasks.cancel`, `credentials.get(ns, key)` / `set(ns, key, value)`: positional only. `prompts`/`skills` `remove({ name })`: object only. `sandbox harness.exec({ command })` vs `handle.exec(command)` (N-17).                                                                           | tsc error, but a docs lookup per call                                              | medium                                   |
| B-11 | **Same verb, different return across server and client.** `prompts.register`/`skills.register` → the declaration on server, `void` on client; `skills.search` sync on server, async on client. Code moved from a tool handler to a UI breaks.                                                                                                                      | tsc error on move                                                                  | low–medium                               |
| B-12 | **Always-present slots typed optional.** `ctx.elicit?`, `ctx.tasks?`, `ctx.tools?`, `ctx.state?`, `session.prompts?` (F-10). README quick starts fail strict tsc or grow `!`.                                                                                                                                                                                      | tsc noise; `!` hides real absence (MCP server)                                     | medium                                   |
| B-13 | **Singular reference accessors exist for some items and not others.** `session.knob(n)`, `session.gate(n)`, `session.channel(n)`; no `session.task(id)`, `session.tool(n)`, state has no singular noun. `session.knob` is hardcoded on the spec's `SessionHarnessProtocol` (`session-harness.ts:1289`), not contributed by `@agentick/knobs` (ADR 27).             | inconsistent; also an architecture violation                                       | low                                      |
| B-14 | **Angular lags React by name and shape.** `useHandle(handle)` vs `fromHandle(read, subscribe)`; no `injectSession`, `injectView`; no `useConnection`. `useValue` accepts `snapshot()` sources, `injectValue` doesn't.                                                                                                                                              | Angular adopters hand-roll (Knowify: `conversation.service.ts:1418`)               | low (one consumer, but it's Knowify)     |
| B-15 | **Lifecycle names.** `app.close()` ≡ `app.closeApp()`; `session.close()` renamed to `end()` (landed); `app.getSession`/`listSessions`/`closeSession` verb-noun methods vs `client.session(id)` accessor. N-08.                                                                                                                                                     | duplicates                                                                         | low                                      |
| B-16 | **Verb vocabulary.** `delete` (state) vs `remove` (prompts, skills) vs `clear` (gates, a state transition, fine) vs `unregister` (credentials, sandbox); `setModel` vs `set`; `read()` = sync snapshot (timeline) vs async fetch (resources); `status(id)` duplicates `get(id).status` (tasks).                                                                    | lookup                                                                             | low                                      |

Non-breaks, checked: telemetry (`log`/`trace`/`metrics`/`on*`) is uniform; `ctx.session` (render info) vs `session` (host handle) have disjoint types and different roots, acceptable; React `[value, setter]` tuples match React.

## 3. The grammar

Eight rules. Each names its precedent and the strongest objection.

### G1. One noun per capability, on every surface

```ts
ctx.state; // render, handler, tree handler
session.state; // host
client.session(id).state;
```

The property name is the capability's noun, identical on `R`, `H`, `T`, `S`, `C`. Renames: `ctx.resource` → `resources`, `ctx.history` → `timeline`, delete `ctx.elicitation` / `session.elicitation` (see G1a).

_Precedent:_ Firestore: `collection("x")` is the same call in the admin and web SDKs, so code moves between them.
_Objection:_ render's timeline is read-only and must not be mistaken for placement (`ctx.timeline` next to `timeline()`). Answer: the type tells you (`ctx.timeline.list()` returns rows; only the node places), and the render rule's `UNPLACED_CONTENT` diagnostic catches the mistake. Two nouns for one thing costs every reader; one noun with a read-only view costs nobody.

**G1a.** When a capability has two roles, the nouns name the roles, not the layers: `elicit` asks (`ctx.elicit.confirm(...)`, `session.elicit.confirm(...)`), `elicitations` is the pending-asks collection that answers (`session.elicitations.respond(id, body)` on server and client). This closes B-33.

### G2. A plural (or mass) property is a collection; collections have one read contract

```ts
session.knobs.list(); // rows: [{ id, value, description, … }]
session.knobs.get("verbose"); // the item
session.knobs.has("verbose");
session.knobs.subscribe(() => rerender()); // any change, no arguments
```

`list()` → rows, `get(id)` → the item or `undefined`, `has(id)` → boolean, `subscribe(cb)` → `Unsubscribe` with a zero-argument callback. The item is:

- **key-value collections** (`state`, `knobs`, `credentials`): the value. `Map` semantics.
- **registries** (`tasks`, `tools`, `skills`, `prompts`, `gates`, `resources`, `timeline`, `elicitations`): the record, the same shape `list()` returns.

Never a live handle. `subscribe(key, fn)` and `subscribeAll` go; the one `subscribe(cb)` fires on any change and bindings compare with `Object.is` on `get(key)`, which is what `useSyncExternalStore` already does.

_Precedent:_ `Map`; the client `Enumerable` contract (`client-core/src/handle-contract.ts:99`) for registries; `useSyncExternalStore(subscribe, getSnapshot)` for zero-arg subscribe.
_Objection:_ "get means two things" (A-14) survives as value-vs-record. It doesn't: `get` returns the item in both, and what an item is follows from what the collection holds. The actual A-14 collision, `get()` with no id returning the current value, is removed by G3.
_Objection:_ per-key subscribe avoids waking unrelated listeners. The listener cost is a function call per change; the re-render cost is already gated by the snapshot comparison. Measure before keeping two subscribe shapes.

### G3. A single-value source reads `.value`

```ts
session.model.value?.modelId;
session.status.value; // was ChannelView.get()
chat.value; // was Snapshottable.snapshot()
```

`get` always takes an id. Anything that holds one value exposes it as a `value` getter plus `subscribe(cb)`. `useValue` / `injectValue` read `.value` and nothing else.

_Precedent:_ Preact signals and Vue `ref` (`.value`). Angular and Solid signals are called instead; see Q2.
_Objection:_ a forgotten `.value` in a template literal prints `[object Object]` into a prompt. True, and a forgotten `()` prints function source; neither is caught by tsc in a template literal. Handles implement `[Symbol.toPrimitive]` to throw `"<noun> used as a primitive; read .value"`, which turns both template interpolation and `==` coercion into a loud error. Truthiness (`if (handle)`) stays silent, which is why G4 keeps handles out of the place where truthiness checks live: render.

### G4. Render declares and reads values; everything else holds collections

```ts
// function root / agentick JSX
const verbose = ctx.knobs.declare("verbose", false, { description: "Explain each step" });
const plan = ctx.state.declare("plan", "Free");
const done = ctx.gates.declare("typecheck", typecheckGate); // { value, active, engaged, section }

// React
const [verbose, setVerbose] = useKnob("verbose", false, { description: "Explain each step" });
const [plan, setPlan] = useSessionState("plan", "Free");
const { active, element } = useGate("typecheck", typecheckGate);
```

A declaration names the item, gives its initial, registers it on first render, and returns the current **value** (React: `[value, setter]`, the `useState` precedent). Declarations exist only in render. `ctx.state`, `ctx.knobs`, `ctx.gates` are the same collection objects in every place; render's type is the read subset plus `declare`, the handler/host type is the read subset plus writes. Code written against render's `ctx.state.get(k)` works unchanged in a handler.

This replaces the shadow rule's type flip (callable ↔ object) with a widening (read-only ↔ read-write), which is safe in one direction and a tsc error in the other.

_Precedent:_ React `useState(initial)` returns the value; Jotai `atom(initial)` declares, `useAtom` reads the value.
_Objection (Ryan's leaning):_ return a `Knob<T>` handle from the declaration so it is the same type as the host reference. Two costs. First, 37% of `useKnob` calls in the corpus declare a boolean (26 of 71 with a literal `true`/`false` initial), and `if (ctx.knobs.declare("verbose", false))` on a handle is always true with no tsc error; TS2774 flags an uncalled function in a condition, nothing flags an always-truthy object. Second, every read grows `.value`. The inconsistency the handle was meant to fix (`ctx.knob` value vs `session.knob` handle) is better fixed by deleting `session.knob` (G5): then nothing returns a knob handle, and there is nothing to be inconsistent with.

### G5. Items are addressed by id through their collection; singular accessors are for scopes

```ts
await session.knobs.set("verbose", true);
await session.gates.override("typecheck", "inactive", "known-flaky check");
session.channel("notices").publish(frame); // a topic, not a collection item
client.session(id); // a scope
```

No per-item handle objects: `session.knob(n)` and `session.gate(n)` are deleted, and their verbs live on the collection. A singular accessor `x(id)` returns a **scope** you call further verbs on: `client.session(id)`, `client.app(id)`, `session.channel(name)`, and `app.session(id)` if Q6 lands.

_Precedent:_ REST resource paths (`/sessions/:id` is a scope, `/sessions/:id/knobs` is a collection addressed by id); Redis (`HSET key field value`, no field objects).
_Objection:_ a handle lets you pass a reference instead of repeating an id. Evidence says it's rarely used: `session.knob(` appears 3 times in docs, 6 in package source, 0 in Knowify. A mass noun (`state`) can't even take a singular accessor, so the handle rule needs an exception on day one. The rule without handles has none.

### G6. Writes are operations: `Promise` on every surface; React setters are `void` and log their failure

```ts
await ctx.state.set("plan", "Pro"); // handler
await session.state.set("plan", "Pro"); // host
await client.session(id).state.set("plan", "Pro");
setPlan("Pro"); // React: void; a rejection reaches the session log
```

Reads from the snapshot (`get`, `has`, `list`, `.value`) are synchronous everywhere. Writes and fetches (`set`, `update`, `delete`, `register`, `dispatch`, `read`, `history`, `search`, `result`) return a `Promise` everywhere; if any surface must be async (the client always crosses the wire), every surface is. A write returns the same thing on server and client (the stored record where there is one, else `void`).

_Precedent:_ React `setState` returns `void`; Firestore writes return `Promise` on admin and web SDKs alike.
_Objection:_ sync server writes are convenient in host scripts. Every write is a journaled, guardable operation that can fail (a guard veto, a store error); a sync signature has nowhere to report that, which is how `session.knob(n).set` ended up swallowing rejections.

### G7. Every verb accepts its command input; `(id)`- and `(id, value)`-shaped verbs also accept positional

```ts
session.gates.clear("typecheck");
session.gates.clear({ name: "typecheck" });
app.credentials.set({ namespace: "github", key: principal, value: token });
```

Underneath it is always the input object (`positionalInput` in `@agentick/utils`), so journals, hooks and wire payloads never change. Three-positional forms (`credentials.set(ns, key, value)`, `gates.override(name, value, reason)`) keep positional up to `(id, value)` and take the rest in the object.

_Precedent:_ the command input already is the journal and wire shape (commit 5996d9ce3); `fetch(url, init)`.
_Objection:_ two shapes per verb doubles the surface. It's one overload set on the spec protocol, one helper, and a conformance obligation (already required for state and knobs).

### G8. Places get what they can legally do, under the same names

| Place | Gets                                                                                                      |
| ----- | --------------------------------------------------------------------------------------------------------- |
| `R`   | reads + declarations + nodes. No writes, no asks, no spawns.                                              |
| `H`   | reads + writes + effects (`elicit`, `tasks`, `sandbox`, `decisions`, `delegation`, `channel`)             |
| `T`   | exactly `H` minus the dispatch-specific fields (`toolCallId`, `progress`, `task`)                         |
| `I`   | operation facets only (`log`, `trace`, `metrics`, `run`); reach the session through the operation's scope |
| `S`   | everything `H` has, plus lifecycle and registration                                                       |
| `C`   | everything wire-exposed, same names and shapes as `S`                                                     |

Bindings: every React `useX(args)` has an Angular `injectX(args)` with the same arguments, returning a `Signal` where React returns a value.

_Objection:_ guards shouldn't ask or spawn. Then it's a `guard` policy question, not a missing slot; a guard that wants to confirm uses `tool:confirm`, and a tree observer that wants to spawn follow-up work has no other door today.

## 4. Change list

LOC is net, rough. Blast radius: **D** = site docs/examples/READMEs, **P** = package tests, **K** = Knowify. Order is dependency order.

| Order | Change                                                                                                                                                                                                                                                                                                                                                                       | Packages                                                              | LOC       | Blast radius                                                                                                                                                                                                                                              | Lands    |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| 1     | **Wire `ctx.emit` → replace with `ctx.channel(name)`** (B-1). Session supplies the per-session publisher where it builds the executor; `ctx.channel(name)` returns the same `ChannelHandle` as `session.channel(name)`; delete `emit`/`HandlerChannelSeed`. Client: `session.channel(name)` → `{ publish, view(cfg?) }`, delete `session.publish` and `session.channelView`. | spec, tool-executor, session, client-core                             | +60/−80   | D 7, P ~10, K 2 (`notify-user.ts` drops its extension)                                                                                                                                                                                                    | before   |
| 2     | **Collection contract in spec** (G2, G3): `KeyValue<V>` and `Registry<R>` read interfaces, zero-arg `subscribe`, `value` getter, `toPrimitive` guard helper in utils; conformance suites assert it.                                                                                                                                                                          | spec, utils, client-core, spec-conformance                            | +150      | none yet                                                                                                                                                                                                                                                  | before   |
| 3     | **State and knobs** (B-2, B-3, B-4, B-8, B-13): `ctx.state` / `ctx.knobs` objects in every place; `declare` in render; `ctx.knobs` in `H`/`T` (and `knob_set` reads it, closing B-21); delete `StateReader`/`KnobReader` callables, `session.knob`, `KnobHandle`, per-key `subscribe` and `subscribeAll`; client `get` returns the value; client `state.update`.             | spec, state, knobs, compiler, session, app, gates (reads knobs)       | +120/−220 | D ~45 (`ctx.knob` 6, `ctx.state(` 5, `session.knob` 3, `subscribeAll` 22), P ~150, K 0                                                                                                                                                                    | before   |
| 4     | **Renames** (B-6, G1): `ctx.resource` → `resources`; `ctx.history.records` → `ctx.timeline.list()`, delete `useHistory` (`useTimeline` returns rows); `session.timeline.read()` → `list()`; delete `ctx.elicitation`/`session.elicitation`, add `session.elicitations`; `app.closeApp` deleted; `session.close` → `end` (already decided).                                   | resources, timeline, elicitation, tool-executor, session, app, client | +80/−120  | D ~65 (`ctx.resource` 20, `ctx.history` 17, `session.close` 17, `session.timeline.read` 4; the other `session.timeline` verbs keep their names), P ~350 (`session.close` 319 mechanical), K ~15 (`ctx.resource` 2, `timeline.read` ~8, `session.close` 5) | before   |
| 5     | **Model as one handle** (B-5, B-6): `model` everywhere is `{ value, set(src), use(mw) }` (`use` host-only); `value` = `{ provider, modelId, capabilities, contextWindow }`; `ctx.model` in `H`; `useActiveModel` → `useModel` (returns the value); client `session.model.value` channel-backed, delete `modelInfo()`.                                                        | spec, session, compiler, compiler-react, model-executor, client-core  | +90/−70   | D ~50 (`useActiveModel` 23, `session.model.` 22), P ~70, K 1 file (`conversation.service.ts` `modelInfo()` → `model.value`, deletes its refetch effect)                                                                                                   | before   |
| 6     | **Tools in render as a collection** (B-5): `ctx.tools` is the tools collection in every place; `R` gets `list`/`get`/`has`, `H`/`T`/`S`/`C` add `dispatch`. `get` returns `ToolInfo`; delete `ToolHandle` from the public surface. Delete client `session.dispatch` (one door).                                                                                              | spec, compiler, tool-executor, client-core                            | +40/−40   | D 7, P ~20, K 5 (`ctx.tools.list`/`dispatch` unchanged)                                                                                                                                                                                                   | before   |
| 7     | **Gates** (B-9): `clear`/`defer`/`override` on the collection everywhere, reason required; `get` → `GateInfo`; delete `session.gate`; `ctx.gates.declare(name, descriptor)` for function roots and agentick JSX, `useGate` wraps it.                                                                                                                                         | gates, compiler, agentick                                             | +90/−60   | D ~27, P ~60, K 2 files (`useGate` unchanged)                                                                                                                                                                                                             | before   |
| 8     | **Curated handles, not raw protocols** (B-5, B-11, B-16): `session.tasks`, `session.resources`, `ctx.skills` become the curated handle types; `register` returns the record on both sides; `skills.search` async everywhere; `remove` → `delete`; delete `tasks.status(id)`.                                                                                                 | tasks, resources, skills, prompts                                     | +60/−80   | D ~15, P ~60, K 0                                                                                                                                                                                                                                         | before   |
| 9     | **Positional forms** (B-10, G7): gates, tasks `cancel`, credentials, prompts/skills `delete(name)`, sandbox `exec`.                                                                                                                                                                                                                                                          | gates, tasks, credentials, prompts, skills, sandbox                   | +50       | additive                                                                                                                                                                                                                                                  | after OK |
| 10    | **Required built-in slots** (B-12): see Q4.                                                                                                                                                                                                                                                                                                                                  | spec, state, elicitation, tasks, tool-executor, mcp                   | +30/−20   | D removes `?`/`!` noise                                                                                                                                                                                                                                   | before   |
| 11    | **Angular parity** (B-14): `injectHandle(handle)`, `injectSession(opts)`, `injectView(handle, opts)`; `injectValue` accepts the same sources as `useValue`; React `useConnection()`. `fromHandle` stays as the lifetime-free primitive.                                                                                                                                      | client-angular, client-react                                          | +80       | additive; K simplifies `conversation.service.ts:1418,1503`                                                                                                                                                                                                | after OK |
| 12    | **`app.sessions` collection** (B-15): `app.sessions.list/get/create/delete`, `app.session(id)` scope; delete `getSession`/`listSessions`/`pageSessions`/`closeSession`/`destroySession` methods.                                                                                                                                                                             | spec, app, gateway, session-store-\*                                  | +120/−150 | D ~20, P ~200, K ~10 (gateway wiring)                                                                                                                                                                                                                     | see Q6   |

"after OK" means additive: it can ship in a 1.x minor. Every other row is a rename or removal; once `1.0.0` publishes (DECISIONS: "agentick 1.0"), it waits for 2.0.

Knowify is light: its heavy surfaces (`ctx.elicit`, `session.timeline.history`, `useGate`, `ctx.tools.dispatch`, client `timeline`/`elicitations`) keep their names. Real edits: `notify-user.ts` (gets simpler), `conversation.service.ts` (model value, optional `injectHandle`), `ctx.resource` ×2, `session.close()` ×1, `timeline.read()` in specs.

## 5. Open questions for Ryan

**Q1. Declarations return a value or a handle?** Recommend **value** (G4): boolean knobs are over a third of declarations and an always-truthy handle fails silently; delete `session.knob` instead of propagating its handle. Confidence: moderate-high. If you want the handle anyway, ship it with the `toPrimitive` guard and a lint rule (`@typescript-eslint/no-unnecessary-condition` flags an always-truthy object in a condition under `strictNullChecks`).

**Q2. `.value` or callable?** Recommend **`.value`** for single-value handles (G3). Callable signals (Solid, Angular) get TS2774 in conditions, which `.value` doesn't; but a callable handle that also carries verbs (`model.set`, `status.subscribe`) is a callable object (the `ctx.log` pattern), which is harder to type, document and destructure. Since G4 keeps handles out of render, the truthiness exposure is host and UI code, where handles are rarely tested for truthiness. Confidence: moderate.

**Q3. `useSessionState` name.** Keep. `useState` is React's; `useSessionState` says where the state lives (the session, not the component). The mapping `useSessionState` ↔ `ctx.state.declare` is one line in the docs. `useKnob` ↔ `ctx.knobs.declare` and `useGate` ↔ `ctx.gates.declare` follow the same rule: the hook is `use` + the singular noun. Confidence: high.

**Q4. Built-in slot optionality.** `ctx.state`, `ctx.elicit`, `ctx.tasks`, `ctx.tools` are optional because the MCP-server handler ctx has no session. Recommend: type the session handler ctx with them required, and give the MCP-server handler its own narrower ctx type; a tool that runs in both declares which ctx it needs. The alternative (keep `?` everywhere) makes every quick start carry `?.` for a deployment most adopters never use. Confidence: moderate; needs a look at how many shipped tools run in both.

**Q5. `ctx.timeline` in render.** Recommend the rename (G1) with the render type exposing only `list()`/`get()`. The risk is someone writing `ctx.timeline.list()` into the tree expecting placement; the render rule's `UNPLACED_CONTENT` already names the fix. Confidence: moderate. Alternative: keep `history` and rename `session.timeline` to `session.history` — worse, because `timeline` is the name in config (`createApp({ timeline })`), the node, the package and the client.

**Q6. `app.sessions` before 1.0?** It's the largest rename (~350 lines touched, gateway and store adapters included) and the app handle is host plumbing most site readers never touch beyond `createApp` and `run`. Recommend **before** anyway: after 1.0 it's frozen until 2.0, and "`client.session(id)` but `app.getSession(id)`" is exactly the kind of mismatch this spec exists to remove. If time forces a cut, this is the one to cut.

**Q7. Per-key subscribe.** G2 deletes `subscribe(key, fn)`. Recommend deleting and measuring: `useSessionState`/`useKnob` already dedupe through `useSyncExternalStore`. If a benchmark shows a real cost with hundreds of keys, add `select(key)` returning a single-value source (G3), not a second subscribe shape.

**Q8. Credentials in handlers.** Credentials never cross the wire, but a tool calling a third-party API needs a token; today that's a session capture (Knowify `kauth.ts`). Recommend `ctx.credentials` in `H` with `get` only, scoped to the dispatch's principal. Out of scope for this spec's change list; flagged because G8 says `H` gets what it can legally do, and reading the caller's own token is legal.
