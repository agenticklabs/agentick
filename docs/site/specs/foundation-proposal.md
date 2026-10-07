# The right shape for agentick's core

Status: proposal for Ryan's decision, 2026-10-03. Nothing is built or changed. Working tree of
`feat/crossings` read as-is.

This document answers every question raised during the week of 2026-09-29 to 2026-10-03 about the
structure of the framework, and proposes one coherent shape and one order of work. It rests on
seven studies written this week, each with file:line evidence: `relationships.md`,
`waiting-requests.md`, `mcp-latest.md`, `asks-and-dispatch.md`, `execution-model.md`,
`substrate-options.md`, `north-star.md`, plus the earlier `crossings.md`, `system-model.md`,
`lifetime-scope.md`, `operation-context.md` and `function-runtime-research.md`. It does not repeat
their evidence; it cites it. Confidence is marked **high / moderate / low** on every judgement.
Facts and judgements are kept apart.

---

## 1. The questions

1. Which concurrency and structure substrate should the core sit on: Effect v4, Effection, or plain
   TypeScript? Can "straddling two worlds" end?
2. Should the loop executor (and the rest) be made stateless, so that an elicitation or a
   confirmation ends the execution and the next request picks it up where it left off? Is that the
   right design? Does it negate the actor design?
3. What is the right shape for `@agentick/runtime`, the core almost everything builds on?
4. The relationship decisions from `relationships.md`: a spawned worker's parent; the parent of the
   session's sub-harnesses and extension harnesses; where a session extension's hooks register;
   telemetry fallback; whether a parent closes its children; opt-in versus automatic cascade; late
   attachment; `parentScope`; the other eight meanings of "parent".
5. Waiting requests: delete the unused durable layer? After a restart, does a session that was
   waiting ask again or get marked interrupted?
6. MCP 2026: is serving it a v2.0 requirement? How do 2025 clients get served? What signal says a
   tool is safe to re-run? One answer verb?
7. Background tasks: may they outlive their session, and who owns them? Does the session suspend
   and resume on their completion?
8. A conditional knob's value when its declaration disappears.
9. Any-owner versus reference counting for nodes with two owners; supervisor policy; sub-harnesses
   as resources or supervised children.
10. Should the structural layer be its own package, with lint rules?
11. Rebuild next to the existing foundation, or reshape in place? Can the spec and conformance
    suites be the north star?
12. Effect v4: when, and in what order relative to everything else?

---

## 2. Diagnosis: why the shapes went wrong

These are the root causes, not the symptom list. Each is one decision that produced a class of
bugs. Evidence is in the cited studies.

1. **Two worlds, one implementation.** Every harness operation has an Effect face and a Promise
   face (`spec/src/protocol/promise-view.ts:97`, `HarnessEdge`). The Promise face was meant for
   adopters; framework code called it too, about 235 times (`substrate-options.md` §2.5), each call
   starting a root fiber on the default runtime. That one decision produced: lost spans (B-32),
   knob writes outside their tick, orphaned stream fibers, inbox handlers nobody owns, an execution
   its session cannot interrupt (`relationships.md` §2.10), and the whole need for a crossings kit.
2. **Structure was left implicit in constructors.** Containment, supervision, lifetime, cascade and
   telemetry all ride on whoever happened to pass `interceptorParent` at construction. The result:
   "parent" has nine meanings, "owner" four, "scope" six (`relationships.md` §3.2); the app builds
   half of a session's harnesses with the app as parent; a session extension's hooks register on
   the app and wrap every sibling session; four harnesses silently fall outside the cascade and
   lose span export; closing is five hand-written lists.
3. **One base class doing twelve jobs.** `BaseHarness` is 2,410 lines and about 85 members:
   identity, three interceptor surfaces plus two inheritance mechanisms, telemetry, seven emitters,
   inbox dispatch, commands and an `fx` proxy, waiting requests with resume and state encoding,
   store context, ready and close. Every harness inherits all of it whether it uses it or not, and
   no concern can be tested or replaced alone.
4. **Waiting is a live fiber, and a waiting session may never be evicted.** `isEvictable` refuses
   any session with an in-flight execution (`app/src/harness.ts:4154`), and every ask parks a
   fiber. So timeouts became memory bounds, a killed process while waiting loses the model's turn
   silently (`execution-model.md` §3.3), and the session is an actor forbidden from deactivating.
5. **A speculative durable layer was added without a consumer.** The pending-request store, the
   request-state codec and the resume path have no production caller and are the wrong shape for
   the protocol they were meant to serve (`waiting-requests.md` §3.3, §4).
6. **The spec is the implementation's type layer.** 80% of its lines are reachable from the public
   API, through twelve channels: `Session` is the whole harness protocol including the loop's
   write-back verbs, `createApp` accepts the journal, bus, inbox, executors and
   `interceptorParent: BaseHarness`, `ctx.resource` carries an Effect face (`north-star.md` §3.2).
   So "keep the same user-facing API" has meant "keep the implementation".
7. **Labels claimed what the code did not do.** The MCP package names the 2026-07-28 revision while
   speaking 2025-11-25 (`mcp-latest.md` §3.1).

The common thread: conveniences were built before the structure that should have carried them.
The design imperative below is what should have come first.

---

## 3. The design imperative

Seven laws. Each names the bug class it prevents. They are the review checklist for every change
to the core, and the lint rules in §6 enforce the ones a machine can check.

| Law                                                                                                                                                                                                                  | Prevents                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **One world.** Framework code is Effect. It never calls a Promise face of itself. Promises exist only at the edge: adopter callbacks coming in (`fromPromise`), hosts and the wire going out.                        | wrong-runtime work, lost context, orphaned fibers, the crossings bug class                   |
| **Every piece of running work belongs to a node, and every node has exactly one parent.** Work can only start through a node's lifetime.                                                                             | unowned execution, unowned inbox handlers, detached streams, "never evict a waiting session" |
| **Relationships are typed edges, never a borrowed field.** Containment, lifetime (`owns`, `links`, `monitors`), causality (`parentOpId`), event fan-in and value fallback are different things with different names. | `telemetryParent = interceptorParent`, nine meanings of "parent"                             |
| **Cascade is lookup through ancestors, never push-down.** Interceptors, telemetry, defaults and `ctx` slots are registries a node provides and a descendant resolves at use time.                                    | the interceptor children set, the per-session snapshot, missing cascade on four harnesses    |
| **A render writes nothing; declarations commit after a successful render.** (Already decided and built for knobs and state.)                                                                                         | render-order bugs, double registration, unreleased knobs                                     |
| **An execution is a function of durable records; the live fiber is a cache.** Every wait has a key; a finished operation is memoized by its id; a suspended execution is resumed, never replayed.                    | lost turns on restart, timeouts as memory bounds, the MCP 2026 mismatch                      |
| **The public contract is a separate spec from the implementation's types.** Public types point only at it.                                                                                                           | the twelve leak channels, "rebuild = port"                                                   |

---

## 4. The core shapes

Six shapes. Everything in agentick is one of them or is built from them.

```mermaid
graph TB
  subgraph structure["Structure (supervision tree)"]
    N[Node<br/>gateway · app · session<br/>identity · one parent · lifetime · state]
    C[Capability<br/>timeline, knobs, tools, model, loop …<br/>mounted on a node; commands; address]
    N -->|mounts| C
    N -->|parent of| N
  end
  subgraph work["Work"]
    O[Operation<br/>id · name · scope · input · outcome<br/>journaled · memoized by id · interceptable]
    C -->|declares commands that run as| O
    O -->|caused by| O
  end
  subgraph planes["Planes"]
    M[Message plane<br/>bus (fan-in) · inbox (flat addresses) · channels]
    D[Durable records<br/>journal · timeline · stores · task records]
    R[Render pass<br/>tree → declarations → request; commit after]
  end
  O -->|publishes to| M
  O -->|appends to| D
  C -->|reads| D
  R -->|declares into| C
```

| Shape               | What it is                                                                                                                                                                                                                                                              | What it is not                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Node**            | A unit with identity, exactly one parent, a lifetime (runtime + scope), a state machine (`created → running ⇄ suspended → closing → closed \| failed`), and registries that cascade. Three kinds: gateway, app, session. A spawned session is a node under its spawner. | A harness. Harnesses are not nodes.                                                            |
| **Capability**      | What a node is built from (today's harnesses): identity, an inbox address, declared commands, state behind a store, close. Mounted on exactly one node; closed in reverse mount order with it.                                                                          | A thing with its own lifetime, interceptor tree or telemetry parent. Those belong to its node. |
| **Operation**       | One unit of work: id, name, scope, input, outcome. Journaled, memoized by id, wrapped by the interceptor cascade, spanned. Causality is per operation (`parentOpId`), crossing every structural boundary.                                                               | A relationship between nodes.                                                                  |
| **Message plane**   | The bus (fan-in writes, isolated reads, keyed by tenant and principal), the inbox (flat addresses, no hierarchy), channels (live state to clients). A separate graph from the node tree, by design.                                                                     | A containment tree.                                                                            |
| **Durable records** | The journal (operations), the timeline (the conversation), the stores (knobs, state, sessions, tasks). The source of truth an execution is a function of.                                                                                                               | A cache of a live fiber.                                                                       |
| **Render pass**     | Tree → declarations → model request, pure; declarations commit after success. One implementation for all three compilers.                                                                                                                                               | A place where state is written.                                                                |

The relationship kinds from `relationships.md` §3.3 map onto these shapes as follows. Nothing is
lost; each kind keeps its own name.

| Relationship kind                                                                  | Where it lives                                                                                          | Name                                               |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Containment (interceptors, telemetry defaults, config defaults, scope coordinates) | Node → Node, Node → Capability                                                                          | `parent`                                           |
| Supervision (who handles my failure)                                               | the same edge, by default                                                                               | `parent` (the supervisor)                          |
| Lifetime                                                                           | the parent edge is the default `owns`; extra `owns` / `links` / `monitors` edges where lifetime differs | `owns`, `links`, `monitors`                        |
| Dynamic extent (per-call middleware, emission target)                              | Operation, the current call                                                                             | `withCallMiddleware`, `withEmissionBus`, unchanged |
| Causality                                                                          | Operation → Operation                                                                                   | `causedBy` (today `parentOpId`)                    |
| Event fan-in                                                                       | bus → bus                                                                                               | `upstream`                                         |
| Value fallback                                                                     | knobs and gates layers                                                                                  | `fallbackLayer`                                    |
| Delegation of requests (escalation)                                                | asks, by `spawner`                                                                                      | `spawner`                                          |
| Acting identity                                                                    | stamped on scope                                                                                        | `principal`, `actor`                               |
| Spawn lineage                                                                      | session → session                                                                                       | `spawner`, `spawnPath`                             |

---

## 5. Decision A: the substrate is Effect v4, and there is one world

**Decision.** Keep Effect, move to v4, and end the two-world split by making the framework
Effect-native through and through: the canonical surface of every capability is its Effect face;
framework code never calls a Promise face; the only Promise crossings are adopter callbacks coming
in and hosts and the wire going out, both through the crossings kit. Confidence: **moderate-high**
on Effect over the alternatives; **moderate** on the exact edge policy (§5.4).

### 5.1 Why not the others

Facts from `substrate-options.md` §3–§5.

- **Effection 4.2** gives strict structured concurrency and resources with plain JavaScript
  semantics, which is attractive. It has no typed errors, no tracing integration, no backpressure
  on its channels, a lazy `halt()` that does nothing unless awaited, one maintainer organisation,
  and about 24k weekly downloads against 51M for Effect. With adopters using Effect at the edges,
  it would mean two runtimes in one process with no shared context or tracing across the bridge.
  That is the two-worlds problem again, by construction.
- **Plain TypeScript on Node 24** has the platform pieces (`AbortSignal.any`,
  `AsyncDisposableStack`, async iterators) but no interruption of running work, no structured
  concurrency, no typed errors, no supervision and no tracing without ambient context. We would
  build what Effection is, prove it the way the crossings kit was proven, and still have adopters
  arriving with Effect at the edge. Same two worlds, plus a runtime of our own to maintain.
- **Effect v4** provides every need in §1 of `substrate-options.md` except a fiber registry for the
  leak check and a durable wait (which we build on our own journal anyway). It is faster than 3.22
  by 2–7× on the operations we care about, has LTS to at least 2029, and its ecosystem packages
  moved with it.

Ryan's objection stands and should be stated plainly: Effect is a heavy model, its public API
changed hard, and a major version two days old carries risk. The answer is not that Effect is
pleasant. It is that the alternatives both recreate the exact problem we are trying to remove, and
that the problem was never Effect; it was calling our own Promise faces from inside.

### 5.2 What v4 changes for us

From `substrate-options.md` §2.

- The crossings kit's fourteen load-bearing Effect 3 behaviours: six are gone (including the
  release-skip bug the kit worked around), three changed, six unchanged. `ManagedRuntime.dispose`
  now interrupts every fiber started through it, which is part of the Owner's job done natively.
- `Runtime<R>` is gone; the shareable thing is a `Context<R>`. `FiberRef` becomes
  `Context.Reference` with no in-place mutation. `Cause` is flat. `Supervisor` is removed, so the
  leak check needs a new way to count live fibers. The Promise edge rejects with the squashed
  typed error, not a wrapper; four sites carry comments assuming the old behaviour.
- The migration is mostly mechanical. The semantic risk concentrates in four places: Promise-edge
  error values, flat `Cause` projections, one `FiberRef.getAndUpdate`, and the test harness.
- A default fork is deferred to a macrotask (about 14µs of latency against 0.2µs with
  `startImmediately`). The kit chose "never on the caller's stack"; on v4 that choice has a latency
  cost to measure, not assume.
- Release risk: 4.0.0 shipped 2026-10-01. Two fixes relevant to us are not yet released: an
  interrupted fiber inside an uninterruptible block can let a typed failure escape (#8650), which
  matters because the kit wraps `Scope.close` in `uninterruptible`; and a woken fiber can resume in
  the waker's async context (#8581), which matters for OpenTelemetry's context manager.

**Timing (moderate confidence):** the migration should be the first large step (§10), because
the new core must be built on v4 and one repository cannot hold both versions behind shared
Effect-typed protocols. Gate the merge on a 4.0.x that carries the #8650 fix, or on the kit not
using the pattern; re-prove the kit on v4 with its own suite before anything is built on it.

### 5.3 What "one world" means concretely

1. Every capability protocol in the spec declares its Effect surface only. `PromiseView` and
   `HarnessEdge` are deleted. `commandStream` returns an Effect-native stream; `command` returns an
   Effect. There is no `fx` property because there is nothing to distinguish it from.
2. Framework code composes with `yield*`. The ~235 `run*` sites and the ~75 `runHarnessProtocol`
   sites are deleted, not wrapped.
3. The crossings kit (`Lifetime`, today's `Owner`) is the only place a Promise is produced from an
   Effect inside the framework, and it is used only at three edges: a host handle for adopters who
   are not inside Effect, the wire, and tests.
4. Adopter callbacks the framework invokes (tool handlers, interceptors, hooks, task bodies,
   resolvers) are accepted in either form, plain async or Effect, exactly as `ToolHandlerResult`
   already allows (`spec/src/data/tool-handler.ts:383`). A plain one is wrapped once with
   `fromPromise`; its `ctx.signal` aborts on interruption; its `ctx.defer` registers on the
   operation's scope.
5. A lint rule shipped with the structure package forbids the structural Effect APIs
   (`Effect.runPromise/runFork/runSync`, `ManagedRuntime`, `Scope.make`, `FiberSet`,
   `forkDetach`) everywhere outside that package.

### 5.4 The public edge: one open choice

Ryan's instruction: assume adopters use Effect at the edges. That removes the reason the Promise
facades existed. Two consistent options remain:

- **(i) Effect-native public API, no facades.** `createApp`, sessions, handles, stores and clients
  are typed in Effect. A non-Effect host calls `Effect.runPromise` itself, which is Effect's normal
  edge, not ours to maintain. The browser client is unaffected (it is a wire client, already
  Effect-dependent, with its own React and Angular bindings).
- **(ii) Effect-native primary API plus one derived host handle.** The same as (i), but the
  crossings kit also exports a Promise-and-async-iterable handle for scripts, tests and hosts that
  do not want Effect. Framework code is forbidden from using it (lint). This is `PromiseView`
  without the sin: generated once, used only outside.

Recommendation: **(i)**, with the kit's host handle available to adopters as a utility, not as a
framework surface. It is the smaller thing to own, and it is what "adopters use Effect at the
edges" literally means. Confidence: **moderate**. The cost is adoption friction for anyone who
does not know Effect; the mitigation is that the three compilers, `createTool`, tool handlers and
the browser client stay plain for people who only write agents and never touch the host API.

---

## 6. Decision B: the execution is resumable, and that completes the actor design

**Decision.** Yes to the direction, with a precise shape: an execution is a function of durable
records (the timeline, the session record, pending asks, the journal), and the live fiber is a
cache that may be dropped at any wait. Confidence: **moderate-high** on the direction (it is
what the code already does on crash); **moderate** on the specific choices below.

### 6.1 What already exists

From `execution-model.md` §4.6 and §5. The crash re-drive is built: a session reopened as
`running` with no turn boundary is marked interrupted, and `resumeExecution` re-enters the same
`runExecutionCore` with the same execution id, seeded from the timeline's cursor, so ticks continue
under the same tick ids. ADR 109 already chose memoize-and-re-drive over replay. The execution,
tick, model-call, dispatch, confirmation and client-call operation ids are already deterministic,
and `lookupTerminal` replays any recorded terminal. What is missing is a deliberate way to leave
the fiber, a durable record of what is awaited, and durability of the in-progress tick.

### 6.2 The shape

1. **Two-tier wait.** An ask first waits in place for a grace window (seconds); if answered, nothing
   changes from today. When the window elapses, or on eviction pressure or shutdown, the execution
   **suspends**: it records its pending asks, releases the fiber, and the session becomes evictable.
   An answer to a live fiber and an answer to a deactivated session are the same message; both
   resolve through the same key. This is Temporal's sticky cache and Restate's suspension, not a
   new idea.
2. **Asks are keyed, serializable data.** `{ key, kind, payload }`, the same shape as an MCP
   `inputRequests` entry (`asks-and-dispatch.md` §5.1 shows the wire payload already is).
   `ctx.elicit` checks the memo first and returns an existing answer. Keys: `toolCallId` for
   confirmations and client-run tools (already so); for `ctx.elicit`, the position of the ask
   within the handler run checked against a fingerprint of the question, with an optional explicit
   name that replaces the position. A mismatch on re-run is a loud typed error, not a silent wrong
   answer.
3. **What an unanswered ask does is the host's choice**, one seam on the crossing (the "seam over
   setting" rule): park (in-process, agentick wire, MCP 2025, inside tasks), unwind (MCP 2026
   ephemeral: end the handler with the pending asks; the MCP edge returns `inputRequired` with the
   answers so far sealed by the SDK's codec), or promote (become a task). The handler never
   branches on transport.
4. **Re-run safety is declared.** A tool that may be unwound says so (reuse `idempotentHint` /
   `readOnlyHint`, or an explicit flag; §9 asks which). Otherwise it is promoted or refused with a
   typed result.
5. **Memoized steps.** `ctx.run(name, fn)` with a key memoizes by `${dispatchOpId}:run:${name}` so a
   re-run handler's side effects before an ask happen once. That reverses the documented
   "journaled is not memoized" stance (`spec/src/data/ops.ts:31-41`), which is why it is a decision
   here and not a fix. Temporal calls these activities; Restate calls them `ctx.run`.
6. **The in-progress tick is durable before dispatch.** Today the assistant entry of tick N is
   written only after every tool of tick N finishes (`loop-executor/src/harness.ts:1699` follows
   `:1645`), so a suspended or killed tick loses the model's response. Recommendation: write the
   assistant entry (with its `tool_use` blocks) before dispatch, and each tool entry as its result
   lands. The timeline becomes the cursor: "an assistant entry with unpaired `tool_use` means
   dispatches are owed". Two invariants change: a render must never send an unpaired `tool_use`
   (the re-drive completes the owed calls before rendering), and tool entries land in completion
   order unless held. The alternative, a durable operation journal, requires every deployment that
   wants restart-safe suspension to ship one, and none ships in this repository. Confidence
   **moderate**; `execution-model.md` §6.2 lays out both.
7. **Suspension must not write a terminal under the execution's or tick's operation id**, or a
   resume replays the suspension instead of running (`execution-model.md` §5.3). Suspension is a
   typed signal on the failure channel, like a guard's veto, caught by the loop, never a memoized
   outcome.
8. **Activation on any message.** Answers and task wakes to a non-live session activate it instead
   of being dropped (`tasks/src/harness.ts:820-845` drops them today; the answer verbs use the
   live-only `findSession`). Multi-node single activation needs a conditional write on the session
   record (`input_required → running` only if the execution id matches); the store protocol is
   upsert-only today (`spec/src/protocol/store.ts:123-140`), so that is a protocol addition.

### 6.3 Does it negate the actor design?

No. It completes it. Facts (`execution-model.md` §6.6): the session already has identity, a
mailbox (`session:<id>`), one message at a time (the handle reservation), supervision of spawned
children, and activation (`resumeSession`). What it lacks is deactivation while waiting. Making
the execution resumable makes the session a **virtual actor** in Orleans' sense, and specifically
a Restate-style virtual object: keyed, one exclusive handler at a time, durable state, a handler
that suspends on an awakeable while keeping the key's exclusivity. The MCP spec's statelessness
is about the server process and the connection, not about the agent; an agent is a _persistent_
tool in the spec's own words, and over MCP 2026 a session is served as a Task.

### 6.4 What the user's next message means while asks are pending

Recommendation (**moderate**): the message steers the execution, and the pending asks of the
current tick resolve as superseded, which is today's rule for confirmations (`declineOnSteer`).
The handler sees a cancellation; the model sees the new message. A client that wants to answer
rather than supersede sends the answer verb. Per-kind exceptions can be added at the ask policy
seam if a real case appears.

---

## 7. Decision C: the shape of the runtime

**Decision.** Two layers where there is one today. The structural layer becomes its own package.
The operations layer stays `@agentick/runtime`, built on it. `BaseHarness` becomes a thin
`Capability`. Confidence: **moderate-high** on the split; **moderate** on package boundaries.

### 7.1 The structural package

Working name `@agentick/supervision`, because the architecture it encapsulates is a supervision
tree. `scope` collides with Effect's `Scope` and agentick's `EventScope` / `scopeId`; `kernel`
was v1's name. Ryan picks.

Contents, each a wrapper over Effect v4's structural APIs or new code where Effect has nothing:

| Piece                                                                                                                                                                                   | Built from                                                                 | New code?                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `Lifetime` (today's `Owner`, moved out of utils)                                                                                                                                        | `Context<R>`, `Scope`, `FiberSet`, `ManagedRuntime` where a layer is owned | re-proved on v4; smaller than today because `dispose` interrupts natively |
| `Node`: kind, one parent, state machine, lifetime, registries                                                                                                                           | `Lifetime` plus plain data                                                 | yes, small                                                                |
| Edges: `owns`, `links`, `monitors`, maintained by the library (a closed node is removed from its parent's children and from every edge)                                                 | plain data plus `Lifetime` releases                                        | yes                                                                       |
| `Registry<T>`: a cascading keyed value with a combine mode (`nearest`, `merge`, `compose`), resolved by walking ancestors, cached per node behind a version                             | plain data                                                                 | yes, small                                                                |
| `Supervisor`: strategy per child kind (`one_for_one`, `one_for_all`, `rest_for_one`), restart limits, escalation to the parent                                                          | `Lifetime` failure reports                                                 | yes                                                                       |
| Crossings: `run`, `fork`, `fromPromise`, `iterate`, `readable`, `Carry`                                                                                                                 | as today                                                                   | ported                                                                    |
| Lint rules: structural Effect APIs forbidden outside this package; layer gate (dependencies point downward only, imports only through public entries), which the atlas already computes | —                                                                          | yes                                                                       |

It knows nothing about sessions, commands, tools or agents. The test of the boundary: a chat
server with rooms, members and moderation rules that cascade from server to room could be built on
it. If not, something agentick-specific leaked in.

Proof obligations, in the style of `crossings.md`: a model-based property suite over random trees
of nodes through spawn, suspend, resume, close and failure, asserting after every step that no
work runs outside a live node, that when an owner ends everything it owns ends, that children
close before parents, that a lookup equals folding the values provided along the ancestor chain,
and that supervision limits hold.

### 7.2 The operations layer (`@agentick/runtime`)

| Piece                            | Today                                                                                     | Proposed                                                                                                                                                        |
| -------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operation runner                 | per harness; phases, idempotent replay, cascade, spans                                    | unchanged in substance; one per node, not per capability; interceptors resolved through the node's `Registry`                                                   |
| Command runner                   | three faces (`fx`, `stream`, `run`)                                                       | one Effect face; stream is `Stream`                                                                                                                             |
| Interceptors                     | `use`/`guard`/`hook` as middleware; four tiers; push-down inheritance; chunk carriers     | the same middleware model (this part is right); inheritance by lookup; chunk interceptors cascade too; the per-call tier stays (dynamic extent is its own kind) |
| Context                          | eight derivation sites on `BaseHarness`                                                   | one `deriveContext` (already the law, ADR 91); `Carry` implemented once on `RuntimeContextRef` as a `Context.Reference`                                         |
| Emitters                         | `emit`, `emitLazy`, `emitDelta`, `emitLog`, `emitProgress`, `emitSignal`, `notifyChannel` | one `emit` plus typed helpers                                                                                                                                   |
| Inbox                            | handlers forked as root fibers (`local-inbox.ts:196`, `:242`)                             | handlers run on the receiving node's lifetime                                                                                                                   |
| Waiting requests                 | registry + durable layer on every harness                                                 | one `Asks` capability: registry, keyed memo, the park / unwind / promote seam, one answer path, one wire verb; the durable layer deleted                        |
| Journal, bus, channels protocols | in runtime                                                                                | unchanged home; still Effect-native                                                                                                                             |
| `BaseHarness`                    | 2,410 lines, ~85 members                                                                  | `Capability`: identity and address, declared commands, mount into a node, emit, close. Roughly a fifth of today.                                                |

ADR 26's goals survive: every capability's writes are operations (journaled, addressable, auditable
across nodes). What changes is that a capability no longer carries lifetime, cascade and telemetry
machinery itself; its node does. "Everything is a harness" becomes "every capability has commands
and an address, and every node has a lifetime."

### 7.3 Where things mount

| Node            | Mounts                                                                                                |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| gateway         | credentials, connectors, transports, the gateway's extensions                                         |
| app             | compiler, loop, model executors, task store, the app's extensions                                     |
| session         | timeline, knobs, state, gates, tool executor, elicitation, tasks, resources, the session's extensions |
| spawned session | the same as a session, under its spawner                                                              |

Mounting decides cascade. The app may still construct a session's capabilities, but they mount on
the session node and get the session's cascade. That is the "two builders, two parents" finding
fixed by design. Shared singletons (loop, model executors, compiler) relate to a session per call
through dynamic extent, as today; no structural edge is invented for them.

---

## 8. The relationship decisions

From `relationships.md` §4.3, each with a recommendation.

| Decision                                                            | Recommendation                                                                                                                                                                                                                                                                                                                                  | Confidence    |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| A spawned worker's containment parent                               | the **spawning session**. Lifetime, abort, escalation, principal and lineage already point there; containment joins them. The app keeps an `owns` edge through its registry. Consequence: the parent session's hooks and `use()` start reaching its workers, which today they never do.                                                         | moderate      |
| Parent of the session's sub-capabilities and extension capabilities | the **session**. The per-session interceptor snapshot then goes.                                                                                                                                                                                                                                                                                | high          |
| Where a session extension's `hook()` registers                      | on the **session node**, which exists before capabilities mount (nodes are created first, then mounted). Today's registration on the app is a leak into sibling sessions.                                                                                                                                                                       | high          |
| Telemetry fallback                                                  | **follows containment** through a `Registry` with `nearest` combine, and `telemetry: false` is an explicit value that stops the walk. That fixes the opt-out under a gateway.                                                                                                                                                                   | high          |
| Does `parent` mean "closes its children"?                           | for **nodes, yes**: a child node closes before its parent (the parent edge is the default `owns` edge). For **capabilities, yes**: resources of their node, reverse mount order. For **adopter-supplied instances**, no: mounted as borrowed (`own: false`). For **detached tasks**, they are owned by the **app** node from submission (§9.7). | moderate      |
| Opt-in versus automatic cascade                                     | **automatic**: a capability cannot be constructed without a node, so leaving out the cascade cannot be written.                                                                                                                                                                                                                                 | high          |
| Late attachment                                                     | **no**: the parent is fixed at construction. Telemetry attached late becomes a registry value the node provides later, resolved at use.                                                                                                                                                                                                         | moderate      |
| `parentScope`                                                       | **derived** from the nearest session ancestor's identity, as its own step with tests on the emitted envelopes, because it changes what goes over the wire and into the journal.                                                                                                                                                                 | moderate      |
| The other eight meanings of "parent"                                | **rename**: bus `upstream`, knobs and gates `fallbackLayer`, spawn `spawner`, escalation target `spawner`, causality `causedBy`.                                                                                                                                                                                                                | moderate-high |

Also decided by the node model: any-owner versus reference counting (§9.9): a node has one parent,
and extra `owns` edges make "any owner ending ends it" the rule; the shared bus is not a node but
a reference-counted resource inside the lifetime layer, which is what the scope-node registry
already is.

---

## 9. The remaining decisions, answered

| #    | Question                                                                         | Recommendation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Confidence    |
| ---- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 9.1  | Delete the unused durable waiting-request layer?                                 | **Yes**, as its own commit, once the keyed-ask design is accepted. The reason is the spec: MCP 2026 keeps answers in the request state or in a task, never in a server-side store pointed to by a token, and the SDK v2 ships the codec. Nothing calls it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | high          |
| 9.2  | A session reopened as `input_required` with no live ask                          | **Mark it interrupted now**, as tasks already do, and let the crash re-drive re-ask. The test that pins the opposite (`interrupted-callback.spec.tsx:197-210`) changes. Independent of everything else; a few lines.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | high          |
| 9.3  | Is serving MCP 2026 a v2.0 requirement?                                          | **Yes.** It was the promise, the SDK has been stable since July, and the design it forces (keyed asks, host-chosen wait behaviour) is the same design the resumable execution needs. One mechanism serves both.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | moderate-high |
| 9.4  | 2025 MCP clients after the migration                                             | the SDK's **stateless legacy serving**, so there is one server path. Loses the 2025 GET stream, resource subscribe and resumability for old clients.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | moderate      |
| 9.5  | Re-run safety signal                                                             | an **explicit `reentrant: true`** on the tool definition, defaulting from `idempotentHint` / `readOnlyHint`. Explicit intent, no extra surface for tools that already carry the hints.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | moderate      |
| 9.6  | One answer verb                                                                  | **Yes**: `session/answer { sessionId, key, response }`, routed by the asker's `replyTo`, with the gateway checking the address belongs to the named session. Replaces two verbs and five copies of delivery code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | high          |
| 9.7  | May background tasks outlive their session? Who owns them?                       | **Nothing outlives its owner; "detached" means owned by the app.** A detached task is owned by the app node from submission; its status goes out on the app's bus and store stamped with the session id. The session is suspended, not dead; the task's completion activates it to deliver the wake. ADR 115's "detach" (a person stops waiting on a call) is renamed "background" to end the collision.                                                                                                                                                                                                                                                                                                                                | moderate      |
| 9.8  | A conditional knob's value when its declaration disappears                       | **Always drop.** The tree decides the value. After a resume, a value the first render does not declare is deleted at that render's commit, which also removes today's inconsistency between in-session release and post-resume. A value that must survive is an explicit option added when someone asks.                                                                                                                                                                                                                                                                                                                                                                                                                                | moderate-high |
| 9.9  | Any-owner vs refcount; supervisor policy; sub-harnesses as resources or children | one parent plus extra `owns` edges, any owner ending ends the node; OTP-style strategies with restart limits, escalating past the limit; sub-capabilities are resources of their node, while external couplings that fail independently (MCP connections, sandboxes, connectors) are supervised child nodes. What "restart" means per kind: a session restarts by resuming from its last checkpoint.                                                                                                                                                                                                                                                                                                                                    | moderate      |
| 9.10 | Own package with lint rules?                                                     | **Yes** (§7.1). The boundary is what enforces the laws.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | high          |
| 9.11 | Rebuild next to the existing core, or reshape in place?                          | **Build the new core next to the old (strangler), inside this repository, after a public spec exists.** Reshaping `BaseHarness` in place is not viable: the relationships study shows the same fields carry different meanings per harness, so every in-place step is a guess about which meaning each call site wanted. The north-star study shows the target has to be defined first: 242 tier-1 tests pass unchanged, about 166 tier-2 tests are rewritten against the public API, and the 783 end-to-end tests that inject a fake model executor are ported to the public `scriptedAdapter`. Harness packages are **ported** onto the new core, family by family, not rewritten; the old core is deleted when nothing mounts on it. | moderate-high |
| 9.12 | Can the spec be the north star?                                                  | **Not as it stands.** Define the public spec as the user contract (about 10.7k lines: data, wire, client, blocks, errors, hooks, leaf protocols) plus the extension contract (about 2.3k lines: stores, transports, extension installers, tool definitions, model adapters), with the Effect types in `store-ctx` and `tasks-store` reconsidered. Public `Session`, `App` and `Gateway` become narrowed interfaces of user-visible verbs. `createApp` stops accepting the journal, bus, inbox, executors and `interceptorParent`; substrate injection moves to the deployment edge typed against the extension contract.                                                                                                                | moderate-high |
| 9.13 | Effect v4 order                                                                  | **first large step**, before the new core (§5.2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | moderate      |

Decisions that remain Ryan's, because they are product calls the evidence cannot settle:

1. §5.4: Effect-native public API with no facades (recommended), or a derived host handle as a
   framework surface.
2. §6.2 point 6: the timeline as the durable cursor for the in-progress tick (recommended), or a
   required durable journal.
3. §6.4: what the next user message means while asks are pending (superseded and steer,
   recommended).
4. §9.3: MCP 2026 in v2.0 (recommended yes).
5. §9.12: whether any of the twelve leak channels count as public API. The recommendation is
   none of them.
6. The structural package's name.

---

## 10. The order of work

Each phase is shippable, deletes code, and has a gate. Nothing merges to `master` before v2.0.
Sizes are rough and **low** confidence.

| Phase | Work                                                                                                                                                                                                                                                                                                                                             | Gate                                                                                                                                            | Deletes                                                                                                                                                                                                                                  | Unblocks                                             |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 0     | Decide this document.                                                                                                                                                                                                                                                                                                                            | Ryan's answers to §9's six open decisions.                                                                                                      | —                                                                                                                                                                                                                                        | everything                                           |
| 1     | **Standalone fixes.** Restart honesty (§9.2). `ctx.elicit` and sandbox asks receive the dispatch's abort signal. `timeoutMs: "never"` means never. MCP labels tell the truth. MCP client cancellation and progress. `<ToolGate>` deleted. Stale comments fixed.                                                                                  | full suite; a failing test first for each                                                                                                       | `<ToolGate>`                                                                                                                                                                                                                             | nothing depends on these; they stop known losses now |
| 2     | **Effect v4 migration** of the existing tree, mechanical. Re-prove the crossings kit on v4 (its suite plus the fourteen-behaviour spec ported). New leak-check approach for fibers.                                                                                                                                                              | full suite, parity, kit suite; a 4.0.x with the #8650 fix or the pattern avoided                                                                | v3 workarounds in the kit (the uninterruptible close, the hand-rolled abort-listener cleanup)                                                                                                                                            | the new core                                         |
| 3     | **The public spec.** Define the user and extension contracts; repoint the public types; narrow `Session`/`App`/`Gateway`; remove substrate injection from `createApp`; re-tier the conformance suites; port the 783 end-to-end tests to `scriptedAdapter`.                                                                                       | typecheck; tier-1 suites unchanged; parity                                                                                                      | the twelve leak channels                                                                                                                                                                                                                 | an honest north star for everything after            |
| 4     | **`@agentick/supervision`**, test-first: contract document, failing tests, model-based suite; `Lifetime` ported from the kit; `Node`, edges, `Registry`, `Supervisor`; lint rules; the layer gate in CI.                                                                                                                                         | its own suites; the chat-server boundary test                                                                                                   | —                                                                                                                                                                                                                                        | the new runtime core                                 |
| 5     | **The new operations core** on it: `Capability`, operation runner per node, cascade by lookup, one context derivation, one emitter, owned inbox handlers, the `Asks` capability, Effect-only faces. Harness families ported one at a time (timeline/knobs/state/gates first, then tools, model, loop, elicitation/tasks, session, app, gateway). | tier-1 unchanged, rewritten tier-2, parity, full e2e after each family                                                                          | `BaseHarness`, `PromiseView`/`HarnessEdge`, the ~310 crossing sites, the interceptor inheritance machinery, the durable request layer, four answer copies, `positional-op-id.ts`, five close lists, `dispatchPolicy` folded into a guard | resumable execution; MCP 2026                        |
| 6     | **Resumable execution**: the suspend exit, two-tier wait, keyed asks, memoized `ctx.run`, tick-N durability, activation on message, conditional write on the session record. Confirmations and client-run tools first (no handler re-run), then `ctx.elicit`.                                                                                    | suspend → evict → answer → completes with the same execution id, no model re-call, no duplicated side effect; crash-while-suspended ≡ suspended | the eviction exception, timeouts as memory bounds, `trackBlockedOnInput`'s bus fold                                                                                                                                                      | serving agents as MCP Tasks                          |
| 7     | **MCP 2026**: SDK v2 swap; unwind at the MCP edge with the SDK codec; promote to Task when the client declared it; the Tasks server (`tasks/get`, `tasks/update`, `tasks/cancel`) on the task store; `ctx.mcp` per request; connection pooling for 2026 servers. Can run alongside phase 6 once phase 5 lands.                                   | MCP conformance (assertions kept, fixtures rewired); a real v2 client answering an `input_required` round                                       | the 2025-only connection router for the modern path                                                                                                                                                                                      | the thing v2 promised                                |

A note on blast radius, since Ryan raised it: phases 1–3 touch nothing adopters depend on except
the public types in phase 3, which is the one change that must happen before anything else can be
honest. Phase 5 is the large one, and it is where the strangler pattern earns its keep: each
family is a reviewable port with a fixed test target, and nothing mixes with the next.

---

## 11. What I am not sure about

- **Effect v4's first weeks.** Two relevant fixes are unreleased. The migration guide claims a
  keep-alive that 4.0.0 does not do. The leak check has no obvious replacement for counting live
  fibers. Each is a known unknown with a workaround, not a blocker, but phase 2 may find more.
- **The exact public contract.** The north-star numbers rest on type reachability, which over- and
  under-reaches (`north-star.md` §7); the 10.7k-line figure is moderate confidence at best.
- **Re-run safety in practice.** The keyed-ask design is only as safe as tool authors' handlers
  before an ask. The memoized `ctx.run` idiom helps; it does not enforce. ADR 109's audit found 8
  of 21 of Knowify's mutating tools are keyless creates.
- **Tick-N durability on the timeline** changes an invariant (unpaired `tool_use` may exist
  between ticks). Providers require a result for every `tool_use` in the next request, so the
  re-drive must complete owed calls before rendering. That is the same rule the crash re-drive
  needs anyway, but it is untested today.
- **Whether the two-tier wait's grace window is worth its complexity** versus always suspending.
  Measure before deciding the default.
- **Everything about the external systems cited** (Temporal, Restate, Orleans, Effection) is from
  documentation and probes, not production use.

---

## 12. The system in one paragraph

A gateway, its apps and their sessions are nodes in a supervision tree: each has one parent, a
lifetime, a state that can be suspended, and registries that cascade by lookup. Capabilities
(timeline, knobs, tools, model, loop, elicitation, tasks …) mount on nodes and declare commands;
every command runs as an operation that is journaled, memoized by its id, wrapped by the
interceptor cascade and spanned. Operations publish to a message plane (bus, inbox, channels) that
is a separate graph, and append to durable records (journal, timeline, stores). A session is a
virtual actor: its execution is a function of those records, its live fiber is a cache, and an
ask is keyed data whose unanswered behaviour the host chooses. Rendering is pure and commits after
success. The whole thing is Effect, one world, with Promises only where adopter code enters and
hosts and the wire leave. The public contract is a spec of its own; the implementation's types are
not it.
