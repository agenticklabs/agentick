# API grammar

The rules every adopter-facing surface follows, where today's API breaks them, and the change for each break. Design only; nothing here has landed. Leading proposal (Ryan, 2026-09-29): one observable-value primitive, the signal (section 3), returned by singular accessors in every place and adapted to each framework by its binding.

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
| B-17 | **Five spellings of "the current value".** `get()` (`KnobHandle`, `ChannelView`), `snapshot()` (`Chat`), `read()` (`session.timeline`), `getSync(key)` (store `View`), `.current` (`session.model`); three listener shapes (zero-arg, `fn(state)`, `fn(frame)`). `useValue` accepts two of them, `injectValue` one.                                                | adapter code per source                                                            | medium                                   |

Non-breaks, checked: telemetry (`log`/`trace`/`metrics`/`on*`) is uniform; `ctx.session` (render info) vs `session` (host handle) have disjoint types and different roots, acceptable; React `[value, setter]` tuples match React.

## 3. The signal primitive

Ryan's direction (2026-09-29): one observable-value primitive, returned by `ctx.knob(...)` and `session.knob(...)` alike, adapted to each framework's idiom by its binding. This section decides whether that is a new primitive, what exactly it is, and where it lives. Sections 4–6 build on it.

### 3.1 What exists

Seven shapes already hold "a current value plus change notification". None is shared.

| Shape                                                 | Read current                                            | Observe                                               | Write                                   | Source                                                                    | Adopter-facing      |
| ----------------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------- | ------------------- |
| `KnobHandle<T>` (`session.knob(n)`)                   | `get()`                                                 | `subscribe(fn)`                                       | `set(v)`: `void`, swallows              | `spec/src/protocol/session-harness.ts:1495`                               | yes                 |
| `ChannelView<T, F>` (`session.status`, `channelView`) | `get()`                                                 | `subscribe(fn(state))`, `onChange(fn(frame))`         | —                                       | `spec/src/client/channel.ts:61`                                           | yes                 |
| `Snapshottable<T>` + `ClientHandle` (`Chat`)          | `snapshot()`                                            | `subscribe(cb)` (zero-arg)                            | verbs on the object                     | `client-core/src/handle-contract.ts:57,70`, `client/src/chat/types.ts:42` | yes                 |
| `ValueSource<T>` (`useValue` / `injectValue`)         | `get()` or `snapshot()` (React); `get()` only (Angular) | `subscribe(cb)`                                       | —                                       | `client-react/src/use-value.ts:5`, `client-angular/src/from-handle.ts:23` | yes (binding input) |
| `View` (store)                                        | `getSync(key)`, `listSync()`                            | `subscribe(key, fn)`, `subscribeAll`, `onChange(evt)` | `write`, `deleteSync` (need `StoreCtx`) | `store/src/view.ts:93`                                                    | no                  |
| `LogView` (store)                                     | `read()`, `snapshot()`                                  | `subscribe(cb)`                                       | `append` (needs `StoreCtx`)             | `store/src/log-view.ts:103`                                               | no                  |
| `Notifier<T>` / `KeyedNotifier` (pubsub)              | — (no value)                                            | `subscribe(fn)` / `subscribe(key, fn)`                | `notify(v)`                             | `pubsub/src/notifier.ts:26`, `keyed-notifier.ts:27`                       | no                  |

Five spellings of "the current value": `get()`, `snapshot()`, `read()`, `getSync(key)`, and `session.model.current`. Three listener shapes: zero-arg, `fn(state)`, `fn(frame)`. This is B-17.

### 3.2 The null hypothesis

_Claim: nothing new is needed. Every row above is already `{ read, subscribe }`, React's external-store contract, and `useValue` already binds it. Pick one spelling, and you're done._

It is mostly right, and it governs the design:

- **No new mechanism.** The primitive is a type plus an adapter over what exists: harness views already hold the value, `Notifier`/`KeyedNotifier` already fan out changes, and harness commands already perform writes. A signal is `{ read, subscribe, set? }` over those three; it owns no storage and no scheduling.
- **Not a signal in the TC39/Angular/Solid/Preact sense.** Those are defined by automatic dependency tracking: a read inside `computed`/`effect` registers an edge, and the graph recomputes glitch-free. Nothing in agentick tracks reads. Render re-runs whole every step (reconciler or function compiler), and UI frameworks do their own derivation. So what we ship is an _observable value cell_: the Svelte store contract (`subscribe`/`set`/`update`), the nanostores `atom`, the TC39 `Signal.State` without its `Watcher`.

Where the null hypothesis fails, and why one shared interface is still warranted:

1. **Seven shapes, zero interop.** `useValue` takes two of them; `injectValue` takes one; `KnobHandle` fits neither binding without an adapter (`get` fits, but `set` is sync-swallowing). One interface makes every value source bindable by one hook.
2. **The read has to be callable.** Ryan's direction is `tone()`, and callable reads carry a type-safety property `.get()` and `.value` lack (3.4). That is a new shape, not a rename.
3. **Metadata rides along.** A knob's `id`, `description`, `valueType`, `options` travel with the value; `KnobHandle` carries only `name`.

Verdict: **a shared interface plus one adapter factory, not a new primitive.** Call it `Signal` (naming collision: see 3.7).

### 3.3 Interface

```ts
// @agentick/spec
export interface ReadonlySignal<T> {
  (): T;
  subscribe(listener: () => void): Unsubscribe;
}

export interface Signal<T> extends ReadonlySignal<T> {
  set(value: T): Promise<void>;
  update(fn: (current: T) => T): Promise<void>;
}

// @agentick/knobs
export interface KnobSignal<T extends KnobPrimitive> extends Signal<T> {
  readonly id: string;
  readonly description?: string;
  readonly valueType: KnobValueType;
  readonly options?: readonly T[];
  readonly readOnly: boolean;
}
```

```ts
const tone = ctx.knob("tone", "terse", { options: ["terse", "chatty"] });

tone(); // "terse"
await tone.set("chatty"); // handler / host
await tone.update((t) => (t === "terse" ? "chatty" : "terse"));
const off = tone.subscribe(() => log(tone()));
tone.description; // declared metadata
```

Decisions, each against the common spelling across TC39 Signals (`Signal.State`: `get`, `set`), Angular (`signal`: call, `set`, `update`, `asReadonly`, `untracked`), Solid (`createSignal`: getter call, setter accepting a value or fn), Preact (`.value`, `peek`, `subscribe`), Svelte stores (`subscribe`, `set`, `update`) and nanostores (`get`, `set`, `subscribe`, `listen`):

| Member                | Choice                                     | Why                                                                                                                                                                                                                                     |
| --------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| read                  | call: `tone()`                             | Angular and Solid, the two frameworks adopters will bind to most; TS2774 coverage (3.4); `useSyncExternalStore(tone.subscribe, tone)` uses the signal itself as `getSnapshot`. TC39's `.get()` rejected: one read form.                 |
| `set(v)`              | `set`                                      | every precedent agrees.                                                                                                                                                                                                                 |
| `update(fn)`          | `update`                                   | Angular, Svelte. Solid overloads the setter instead; one verb per meaning is clearer.                                                                                                                                                   |
| writes return         | `Promise<void>`                            | Every write is a journaled, guardable operation that can be vetoed (G6). Precedents return `void` because their writes can't fail; ours can. The React adapter returns `void` and logs the rejection.                                   |
| `subscribe(listener)` | zero-arg listener, not called on subscribe | The `useSyncExternalStore` and `ClientHandle` contract. Svelte/Preact/nanostores' immediate call-with-value is nanostores' `subscribe`; its non-immediate form is `listen`. We need only one, and the one React needs is non-immediate. |
| `peek()`              | **omitted**                                | `peek` means "read without tracking". Nothing tracks, so it would be a second name for `tone()`.                                                                                                                                        |
| `asReadonly()`        | omitted in v1                              | Types already narrow: a render ctx signal is typed `ReadonlySignal` where writes aren't allowed. Add when a caller needs to hand out a read-only view at runtime.                                                                       |
| `computed` / `effect` | **not in v1**                              | See 3.6.                                                                                                                                                                                                                                |
| binding               | members never use `this`                   | `tone.subscribe` and `tone` pass unbound, as `useSyncExternalStore` and `inject(DestroyRef).onDestroy` need.                                                                                                                            |
| metadata              | own properties on the function             | `tone.id`, `tone.description`. A function object carries properties the way `ctx.log` already does.                                                                                                                                     |

`ReadonlySignal` is what reads-only sources implement: `session.status`, `session.model` on the client, `chat.state`, and every signal in the render ctx type.

### 3.4 The interpolation pitfall

A forgotten `()` is the signal's characteristic bug. Where it lands:

| Site                                    | Today's value return | `.value` handle              | Callable signal, no guard                                                      | Callable signal + guard (recommended) |
| --------------------------------------- | -------------------- | ---------------------------- | ------------------------------------------------------------------------------ | ------------------------------------- |
| `` `Tone: ${tone}` `` in a prompt       | correct              | `[object Object]`, silent    | function source, silent                                                        | **correct** (`"terse"`)               |
| `if (verbose)` / `verbose ? a : b`      | correct              | always true, silent          | **tsc error TS2774** (strictNullChecks)                                        | **tsc error TS2774**                  |
| `tone === "terse"`                      | correct              | tsc error TS2367             | tsc error TS2367                                                               | tsc error TS2367                      |
| `section({ title }, tone)` (node child) | correct              | tsc error (not `AgentNodes`) | tsc error; runtime `INVALID_NODE`, dropped (`compiler/src/materialize.ts:137`) | renders the value (see Q10)           |
| `JSON.stringify({ tone })`              | correct              | `{"tone":{…}}`               | `{}`: functions are dropped                                                    | **correct** (`toJSON`)                |

Recommendation: **adopt Preact's precedent.** Preact signals define `toString`, `valueOf` and `toJSON` to return the value, so a signal interpolated or serialized by mistake does the right thing. We set `[Symbol.toPrimitive]` (covers template literals, `+`, `==`), `toString` and `toJSON` on the signal function to read the current value. The forgotten `()` then produces the right prompt text instead of function source, and the one case coercion can't fix, truthiness, is exactly the case TS2774 catches.

Rejected alternative: make `toPrimitive` **throw** (loud instead of lenient). That's the right call for a `.value` object, where coercion is never meaningful. For a signal, `${tone}` has one sensible meaning, the prompt is the product, and a throw mid-render aborts a model call over a cosmetic omission. Lenient wins.

Also recommended, not required: the docs' eslint preset enables `@typescript-eslint/no-unnecessary-condition`, which catches `verbose && …` (TS2774 covers `if` and `?:` conditions; I'm not certain it covers the left operand of `&&`: confidence moderate, verify on TS 5.9 before relying on it).

### 3.5 Where it lives

| Piece                                                                               | Home               | Why                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ReadonlySignal<T>`, `Signal<T>` types                                              | `@agentick/spec`   | Pure types; spec already types the protocols that return them (`session.knob`, client handles). Spec has no workspace deps, so no cycle.                                                    |
| `defineSignal({ read, subscribe, write?, meta? })`: adapter over an existing source | `@agentick/pubsub` | Sits next to `createNotifier`; every consumer (`store`, `compiler`, `client-core`, `state`, `knobs`, `session`) already depends on pubsub. Attaches `toPrimitive`/`toString`/`toJSON` once. |
| `signal(initial)`: an in-memory writable (fakes, client-local state)                | `@agentick/pubsub` | Built on `defineSignal` + `createNotifier`, ~20 lines. Doubles under `/testing` use it.                                                                                                     |
| `KnobSignal`, `StateSignal`                                                         | `knobs`, `state`   | Metadata is per-capability; each harness owns its signal type (ADR 27).                                                                                                                     |

No external signal library. The case for one would be `computed`/`effect` with glitch-free tracking; section 3.6 declines those for v1, and without them a library is ~40 lines of our own code replaced by a dependency and a second reactivity model inside Angular/React apps. TC39 interop: if `Signal.State` ships, `defineSignal` can wrap one (`read: () => s.get()`, `subscribe` via a `Watcher`), so nothing in this interface blocks adoption later.

### 3.6 `computed`

Not in v1. Render already recomputes everything each step, so a derived value in render is just code (`const loud = tone() === "chatty"`). In UI code, each framework derives better than we would: React `useMemo`, Angular `computed(() => injected())`. The one real use, a derived signal handed across the wire, has no consumer today. Adding `computed` later is additive; adding dependency tracking later is not a breaking change to `Signal<T>` either, because a tracking read is still `tone()`. Confidence: high.

### 3.7 Naming collision

"Signal" already means two things in this codebase:

- `ctx.signal`: the dispatch's `AbortSignal` (web standard), on the same ctx that will return knob signals.
- the **runtime-signal family** (log and progress): event domain `*:signal:*`, `spec/src/data/signals.ts`, `spec/src/client/signals.ts`, the `OnSignalOptions` type. Adopter-facing names in that family are `onLog`/`onProgress`/`ctx.log`/`ctx.progress`; "signal" appears in prose, the event domain and one options type.

Recommendation: take `Signal<T>` for the value primitive (the industry term, the one adopters will search for) and rename the runtime family out of the public surface: prose says "log and progress events", `OnSignalOptions` → `OnEventOptions`. The wire event domain `*:signal:*` is internal routing and can keep its name until the next wire revision. `ctx.signal` stays: `AbortSignal` is a type every adopter knows, and the property name matches `fetch({ signal })`. Confidence: moderate; the alternative, `Cell<T>`, avoids every collision but names nothing an adopter already knows.

### 3.8 Bindings

```ts
// React: the signal is its own getSnapshot
export function useSignal<T>(signal: ReadonlySignal<T>): T {
  return useSyncExternalStore(signal.subscribe, signal, signal);
}

export function useKnob(id, initial, options) {
  const knob = knobSignal(useBridges().knobs, id, initial, options); // the writable signal render's type hides
  const value = useSignal(knob);
  const set = useCallback((next) => void knob.set(next).catch(logToSession), [knob]);
  return [value, set] as const;
}
```

```ts
// Angular: an Angular signal kept in sync, released with the injector
export function injectSignal<T>(source: ReadonlySignal<T>): Signal<T> {
  const value = signal(source());
  inject(DestroyRef).onDestroy(source.subscribe(() => value.set(source())));
  return value.asReadonly();
}
```

Can ours **be** an Angular signal? Only by building on Angular's reactive-node internals (`@angular/core/primitives/signals`: `SIGNAL` symbol, `producerAccessed`), which would put `@angular/core` under every agentick signal. No. `toSignal` doesn't fit either: it takes an RxJS-style `Subscribable` (`subscribe(observer) → { unsubscribe }`), and ours returns a plain `Unsubscribe`. The 5-line `injectSignal` above is today's `injectValue` with one source shape; `computed(() => injected())` then works natively.

`useValue`/`injectValue` rename to `useSignal`/`injectSignal` and accept only `ReadonlySignal` (the `get()`/`snapshot()` union goes). Preact's `useSignal(initial)` _creates_ a signal; ours _reads_ one. Adopters of both in one app is unlikely; flagged in Q11.

### 3.9 Adoption

| Today                                                               | Becomes                                                                                                             |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `KnobHandle<T>` (spec, hardcoded on session)                        | `KnobSignal<T>` from `@agentick/knobs`, contributed to `session` by augmentation (fixes the ADR 27 violation, B-13) |
| `ctx.knob(...)` → value                                             | → `KnobSignal<T>` (same object as `session.knob(id)` for the same session)                                          |
| `ctx.state(k, init)` → value                                        | → `StateSignal<T>` (4.4)                                                                                            |
| `session.gate(n)` → `GateHandle`                                    | → `GateSignal`: `ReadonlySignal<GateValue>` + `clear`/`defer`/`override` + descriptor                               |
| `session.status: ChannelView`                                       | `ReadonlySignal<SessionStatus \| undefined>` (the view keeps `onChange`/`close` for its frame feed)                 |
| `ChannelView<T>` generally                                          | implements `ReadonlySignal<T>`; `get()` removed; `subscribe` becomes zero-arg                                       |
| `session.model` (server `current`/`setModel`; client `modelInfo()`) | `Signal<ModelInfo \| undefined>` on server (`set(adapter)`), `ReadonlySignal` on client                             |
| `Chat` (`Snapshottable<ChatState>`)                                 | `chat.state: ReadonlySignal<ChatState>`; `Snapshottable` deleted                                                    |
| `useValue` / `injectValue` / `fromHandle`                           | `useSignal` / `injectSignal`; `fromHandle` deleted                                                                  |
| `View`, `LogView`, `Notifier`                                       | unchanged; they're the substrate signals are built over, not adopter surface                                        |
| client collection handles (`Enumerable`)                            | unchanged: a collection is not a value. `useHandle(h)` stays the collection binding                                 |

## 4. The grammar

Rules G1, G2, G6, G7, G8 stand from the first draft; G3–G5 are rewritten around signals.

### G1. One noun per capability, on every surface

```ts
ctx.state; // render, handler, tree handler
session.state; // host
client.session(id).state;
```

The property name is the capability's noun, identical on `R`, `H`, `T`, `S`, `C`. Renames: `ctx.resource` → `resources`, `ctx.history` → `timeline`, delete `ctx.elicitation` / `session.elicitation`.

_Precedent:_ Firestore: `collection("x")` is the same call in the admin and web SDKs, so code moves between them.
_Objection:_ render's timeline is read-only and could be mistaken for placement (`ctx.timeline` next to `timeline()`). The type says otherwise (`ctx.timeline.list()` returns rows; only the node places) and `UNPLACED_CONTENT` catches the mistake. Two nouns cost every reader.

**G1a.** When a capability has two roles, the nouns name the roles: `elicit` asks (`ctx.elicit.confirm(...)`, `session.elicit.confirm(...)`); `elicitations` is the pending-asks collection that answers (`session.elicitations.respond(id, body)`, server and client). Closes B-33.

### G2. The plural is the collection; collections share one read contract

```ts
session.knobs.list();             // rows: [{ id, value, description, … }]
session.knobs.get("verbose");     // the item
session.knobs.subscribe(() => …); // any change, no arguments
```

`list()` → rows, `get(id)` → the item or `undefined`, `has(id)`, `subscribe(cb)` with a zero-argument callback. For key-value collections (`state`, `knobs`, `credentials`) the item is the value (`Map`); for registries (`tasks`, `tools`, `skills`, `prompts`, `gates`, `resources`, `timeline`, `elicitations`) it is the record `list()` returns. `subscribe(key, fn)` and `subscribeAll` go: per-item observation is the item's signal (G4).

_Precedent:_ `Map`; the client `Enumerable` contract (`client-core/src/handle-contract.ts:99`).
_Objection:_ per-key subscribe avoids waking unrelated listeners. It still exists, as `ctx.knob(id).subscribe`; the collection's `subscribe` is for list views.

### G3. One value is a signal; read it by calling it

```ts
session.status();
session.model(); // { provider, modelId, capabilities, contextWindow } | undefined
await session.model.set(anthropic("claude-opus-5-5"));
chat.state();
```

Anything that holds one value is a `ReadonlySignal` or `Signal` (section 3). `get` always takes an id; a zero-argument `get()`, `snapshot()` or `read()` is always a signal call instead. Closes B-17 and the ledger's A-14.

### G4. The singular returns a signal, everywhere; render passes an initial to declare

```ts
// function root / agentick JSX: declare (initial + options) → signal
const tone = ctx.knob("tone", "terse", { options: ["terse", "chatty"] });
const plan = ctx.state("plan", "Free");
system(`Answer in a ${tone} voice.`);           // toPrimitive: "terse"
if (plan() === "Pro") …

// handler / host / client: reference (id only) → the same signal type
await ctx.knob("tone").set("chatty");
session.knob("tone")();
await client.session(id).state("plan").set("Pro");

// React: the binding adapts the signal to the idiom
const [tone, setTone] = useKnob("tone", "terse", { options: ["terse", "chatty"] });
const [plan, setPlan] = useSessionState("plan", "Free");
const knobs = useKnobs();                        // rows, re-rendering on any change
```

- `x(id, initial, options?)` declares: registers on first render, returns the signal. Render only; the handler, host and client types have no initial parameter.
- `x(id)` references: never registers; the signal's value is `T | undefined` until something declares it.
- Same session, same id → the same signal type with the same metadata, in every place. This is Ryan's `KnobSignal<T>` from `ctx.knob` and `session.knob` alike.
- In the render ctx the signal is typed `ReadonlySignal` (render doesn't write); in handlers, host and client it's writable. Code moving from render to a handler only gains methods.

_Precedent:_ Angular `signal()`/Solid `createSignal()` return the signal from the declaring call; React's `useState` returns the value, which is what the React binding does.
_Objection (my first draft):_ declarations should return plain values because an always-truthy handle makes `if (ctx.knob("verbose", false))` silently wrong, and 37% of declarations are boolean (26 of 71 `useKnob` calls with a literal boolean). A **callable** signal defeats that objection: TS2774 rejects an uncalled function in a condition, which it never did for an object with `.value`. Interpolation and serialization are covered by 3.4. What's left is a compile error at every migrated truthiness check, which is the migration guide, not a hazard.

### G4a. State: the mass noun is callable

`state` has no singular noun, so the collection and the singular share a name: `ctx.state` is the collection, and calling it returns a `StateSignal<T>`. That's the English rule for mass nouns ("state" as in "sheep"), and the codebase's own callable-object precedent (`ctx.log(...)` and `ctx.log.info(...)`; `ctx.progress(...)` and `ctx.progress.begin(...)`).

| Option                               | Declare                             | Reference (host)            | Collection              | Verdict                                                                                                                                                                                         |
| ------------------------------------ | ----------------------------------- | --------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Callable mass noun** (recommended) | `ctx.state("plan", "Free")`         | `session.state("plan")`     | `session.state.list()`  | Same shape as `knob`/`knobs` with one word; today's render call site is unchanged apart from the return type; `ctx.state` becomes one object in every place, which kills the shadow rule (B-2). |
| `declare` verb                       | `ctx.state.declare("plan", "Free")` | needs a second verb (`ref`) | `session.state.list()`  | Two verbs where knobs need none; asymmetric with `ctx.knob(...)` unless knobs also move to `ctx.knobs.declare`, which undoes Ryan's `ctx.knob`.                                                 |
| Noun pair `value`/`values`           | `ctx.value("plan", "Free")`         | `session.value("plan")`     | `session.values.list()` | Symmetric with knob/knobs, but renames a concept that is `@agentick/state`, `createApp({ state })` and `useSessionState` everywhere else.                                                       |
| Noun pair `state`/`states`           | `ctx.state("plan", "Free")`         | `session.state("plan")`     | `session.states.list()` | Symmetric, but "the session's states" reads as a state machine.                                                                                                                                 |

_Objection:_ a callable collection is harder to type and document than a plain object. It's the `ctx.log` pattern: an interface with a call signature plus members, already shipped and documented. React stays `useSessionState(key, initial)` so it never meets React's `useState`.

### G5. Singular accessors return signals or scopes; nothing else

```ts
session.knob("tone"); // KnobSignal
session.gate("typecheck"); // GateSignal: gate() → "inactive" | "active" | "deferred"; .clear(), .override(v, reason)
session.channel("notices"); // a topic scope: publish, subscribe
client.session(id); // a session scope
```

`x(id)` returns either a signal (one value, observable, maybe writable) or a scope (an object you call more verbs on). Items without a value (a task, a tool) are addressed through their collection by id (`session.tasks.cancel(id)`), not by per-item objects.

_Precedent:_ REST (`/sessions/:id` scope, `/sessions/:id/knobs` collection); Angular/Solid signals for value items.
_Objection:_ this reinstates per-item handles my first draft deleted. The reason to delete them was that they were a third shape (`KnobHandle`) with swallowed writes and no binding support. As signals they are the shape everything binds to, so they earn their place.

### G6. Writes are operations: `Promise` on every surface; React setters are `void` and log their failure

```ts
await ctx.state("plan").set("Pro"); // handler
await session.state.set("plan", "Pro"); // host, collection form
await client.session(id).knob("tone").set("chatty");
setPlan("Pro"); // React: void; a rejection reaches the session log
```

Reads (signal calls, `get`, `has`, `list`) are synchronous everywhere. Writes and fetches return a `Promise` everywhere; if any surface must be async (the client crosses the wire), every surface is. A write returns the same thing on server and client.

_Objection:_ sync writes are convenient in host scripts. Every write is a journaled, guardable operation that can fail; a sync signature has nowhere to report that, which is how `session.knob(n).set` ended up swallowing rejections.

### G7. Every verb accepts its command input; `(id)`- and `(id, value)`-shaped verbs also accept positional

```ts
session.gates.clear("typecheck");
session.gates.clear({ name: "typecheck" });
app.credentials.set({ namespace: "github", key: principal, value: token });
```

Underneath it is always the input object (`positionalInput`, `@agentick/utils`), so journals, hooks and wire payloads never change. Positional stops at `(id, value)`; the rest goes in the object.

### G8. Places get what they can legally do, under the same names

| Place | Gets                                                                                                          |
| ----- | ------------------------------------------------------------------------------------------------------------- |
| `R`   | read-only signals + declarations + nodes. No writes, asks, spawns.                                            |
| `H`   | writable signals + collections + effects (`elicit`, `tasks`, `sandbox`, `decisions`, `delegation`, `channel`) |
| `T`   | exactly `H` minus the dispatch-specific fields (`toolCallId`, `progress`, `task`)                             |
| `I`   | operation facets (`log`, `trace`, `metrics`, `run`)                                                           |
| `S`   | everything `H` has, plus lifecycle and registration                                                           |
| `C`   | everything wire-exposed, same names and shapes as `S`                                                         |

Bindings: every React `useX(args)` has an Angular `injectX(args)` with the same arguments, returning an Angular `Signal` where React returns a value.

## 5. Change list

LOC is net, rough. Blast radius: **D** = site docs/examples/READMEs, **P** = package tests, **K** = Knowify. Order is dependency order.

| Order | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Packages                                                                    | LOC       | Blast radius                                                                                                                  | Lands    |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------- | -------- |
| 1     | **Wire `ctx.emit` → replace with `ctx.channel(name)`** (B-1). Session supplies the per-session publisher where it builds the executor; delete `emit`/`HandlerChannelSeed`. Client: `session.channel(name)` → `{ publish, view(cfg?) }`; delete `session.publish`, `session.channelView`.                                                                                                                                                                                                  | spec, tool-executor, session, client-core                                   | +60/−80   | D 7, P ~10, K 2 (`notify-user.ts` drops its extension)                                                                        | before   |
| 2     | **Signal primitive** (section 3): `ReadonlySignal`/`Signal` in spec; `defineSignal` + `signal(initial)` in pubsub with `toPrimitive`/`toString`/`toJSON`; conformance obligation "a harness's value surfaces are signals".                                                                                                                                                                                                                                                                | spec, pubsub, spec-conformance                                              | +120      | none                                                                                                                          | before   |
| 3     | **Bindings** (3.8, B-14): `useSignal`/`injectSignal` replace `useValue`/`injectValue`/`fromHandle`; add `injectHandle`, `injectSession`, `injectView`, `useConnection`; `useKnobs()`.                                                                                                                                                                                                                                                                                                     | client-react, client-angular, knobs/react                                   | +90/−50   | D ~15 (`useValue` 10, `injectValue` 3), K 1 file (`conversation.service.ts:1418,1503` gets shorter)                           | before   |
| 4     | **Knobs and state on signals** (G4, G4a; B-2, B-3, B-4, B-8, B-13): `ctx.knob`/`ctx.state` return signals in every place; `ctx.knobs`/`ctx.state` collections in `H`/`T` (`knob_set` reads `ctx.knobs`, closing B-21); `session.knob` moves to `@agentick/knobs` augmentation; delete `KnobHandle`, `KnobReader`, `StateReader`, `HandlerState`, per-key `subscribe`, `subscribeAll`; client `knob(id)`/`state(key)` signals over the existing fold/poll; client `get` returns the value. | spec, state, knobs, compiler, session, app, gates                           | +150/−240 | D ~45 (`ctx.knob` 6, `ctx.state(` 5, `session.knob` 3, `subscribeAll` 22; `useKnob`/`useSessionState` unchanged), P ~150, K 0 | before   |
| 5     | **Single values as signals** (G3): `session.status`, `session.model` (server + client; delete `current`/`setModel`/`modelInfo()`), `chat.state`; `ChannelView` implements `ReadonlySignal`; `useActiveModel` → `useModel`; `ctx.model` in `H`.                                                                                                                                                                                                                                            | spec, session, client-core, client, compiler-react, model-executor          | +100/−110 | D ~60 (`useActiveModel` 23, `session.model.` 22), P ~90, K 1 file (`modelInfo()` refetch effect deleted)                      | before   |
| 6     | **Gates** (B-9): `session.gate(n)` → `GateSignal`; `clear`/`defer`/`override` also on the collection, reason required; `get` → `GateInfo`; `ctx.gate(name, descriptor)` for function roots and agentick JSX, `useGate` wraps it.                                                                                                                                                                                                                                                          | gates, compiler, agentick                                                   | +100/−60  | D ~27, P ~60, K 2 files (`useGate` unchanged)                                                                                 | before   |
| 7     | **Renames** (B-6, G1): `ctx.resource` → `resources`; `ctx.history.records` → `ctx.timeline.list()`, delete `useHistory`; `session.timeline.read()` → `list()`; delete `ctx.elicitation`/`session.elicitation`, add `session.elicitations`; delete `app.closeApp`; `session.close` → `end` (decided); runtime-signal family renamed out of public names (3.7).                                                                                                                             | resources, timeline, elicitation, tool-executor, session, app, client, spec | +80/−120  | D ~65 (`ctx.resource` 20, `ctx.history` 17, `session.close` 17), P ~350 (`session.close` 319, mechanical), K ~15              | before   |
| 8     | **Tools in render as a collection** (B-5): `ctx.tools` is the collection everywhere (`R`: `list`/`get`/`has`; others add `dispatch`); delete public `ToolHandle`, client `session.dispatch`.                                                                                                                                                                                                                                                                                              | spec, compiler, tool-executor, client-core                                  | +40/−40   | D 7, P ~20, K 5 (unchanged calls)                                                                                             | before   |
| 9     | **Curated handles, not raw protocols** (B-5, B-11, B-16): `session.tasks`, `session.resources`, `ctx.skills` become curated handles; `register` returns the record on both sides; `skills.search` async everywhere; `remove` → `delete`; delete `tasks.status(id)`.                                                                                                                                                                                                                       | tasks, resources, skills, prompts                                           | +60/−80   | D ~15, P ~60, K 0                                                                                                             | before   |
| 10    | **Required built-in slots** (B-12): Q4.                                                                                                                                                                                                                                                                                                                                                                                                                                                   | spec, state, elicitation, tasks, tool-executor, mcp                         | +30/−20   | D loses `?`/`!` noise                                                                                                         | before   |
| 11    | **Positional forms** (B-10, G7).                                                                                                                                                                                                                                                                                                                                                                                                                                                          | gates, tasks, credentials, prompts, skills, sandbox                         | +50       | additive                                                                                                                      | after OK |
| 12    | **`app.sessions` collection** (B-15): `app.sessions.list/get/create/delete`, `app.session(id)` scope; delete the verb-noun methods.                                                                                                                                                                                                                                                                                                                                                       | spec, app, gateway, session-store-\*                                        | +120/−150 | D ~20, P ~200, K ~10                                                                                                          | Q6       |

"after OK" means additive: it can ship in a 1.x minor. Every other row is a rename or removal; once `1.0.0` publishes, it waits for 2.0.

Migration is compiler-guided for the signal rows: `ctx.knob(...)` in a condition fails TS2774, in a comparison TS2367, as a node child the `AgentNodes` type; in a template literal it keeps working through `toPrimitive`.

Knowify stays light: `ctx.elicit`, `session.timeline.history`, `useGate`, `ctx.tools.dispatch` and the client `timeline`/`elicitations` handles keep their names. Real edits: `notify-user.ts` (simpler), `conversation.service.ts` (model signal, `injectSignal`/`injectHandle`), `ctx.resource` ×2, `session.close()` ×1, `timeline.read()` in specs.

## 6. Open questions for Ryan

**Q1. Signal: shared interface or new primitive?** Recommend **shared interface + adapter** (3.2): `ReadonlySignal`/`Signal` types in spec, `defineSignal` in pubsub over existing views and notifiers, no dependency tracking, no library. Confidence: high.

**Q2. `toPrimitive` lenient or throwing?** Recommend **lenient** (Preact): `${tone}` renders the value, `JSON.stringify` serializes it, truthiness is TS2774's job. Confidence: moderate-high.

**Q3. `useSessionState` name.** Keep; the hook is `use` + the declaration's noun (`useKnob`, `useGate`, `useSessionState`), and `useSessionState` never meets React's `useState`. Confidence: high.

**Q4. Built-in slot optionality.** `ctx.state`, `ctx.elicit`, `ctx.tasks`, `ctx.tools` are optional because the MCP-server handler ctx has no session. Recommend required on the session handler ctx, with a narrower MCP-server handler ctx type. Confidence: moderate; count tools that run in both first.

**Q5. `ctx.timeline` in render.** Recommend the rename (G1), render type `list()`/`get()` only. Confidence: moderate.

**Q6. `app.sessions` before 1.0?** Recommend before: after 1.0 the `client.session(id)` / `app.getSession(id)` mismatch is frozen until 2.0. If time forces a cut, cut this one.

**Q7. Per-key subscribe.** Resolved by signals: per-item observation is `ctx.knob(id).subscribe`; the collection's `subscribe` is for list views. Delete `subscribe(key, fn)`/`subscribeAll`.

**Q8. Credentials in handlers.** Recommend `ctx.credentials.get` in `H`, scoped to the dispatch's principal. Out of this change list.

**Q9. State's singular.** Recommend the **callable mass noun** (G4a): `ctx.state("plan", "Free")` declares, `session.state("plan")` references, `session.state.list()` enumerates. Confidence: moderate-high; the runner-up is `ctx.state.declare` plus `ref`, which costs two verbs knobs don't need.

**Q10. Signals as node children.** Accept a `ReadonlySignal<string | number>` in `AgentNodes` and render its value, the Preact precedent for signals in JSX text. It completes the lenient-coercion story (`section({ title: "Tone" }, tone)` works). Recommend yes; +10 LOC in `materialize.ts` and the `AgentNodes` type. Confidence: moderate.

**Q11. Signal naming.** Recommend `Signal<T>` for the primitive and renaming the log/progress family out of the public surface (3.7). Alternative `Cell<T>`: no collisions, but unfamiliar. Confidence: moderate.

**Q12. `computed` in v1.** Recommend no (3.6). Confidence: high.
