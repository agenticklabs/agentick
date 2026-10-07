# The execution model: a live fiber today, and what a resumable one would take

Status: research, 2026-10-03. Nothing here is built or changed. Every claim about the code cites
the working tree of `feat/crossings` as it stands (uncommitted changes included); §8 collects
the citations. Judgements carry a confidence level and are kept apart from facts.

Companion documents this one builds on rather than repeats:

- [`waiting-requests.md`](./waiting-requests.md) — the ask/answer plumbing (registry, the unused
  durable request layer, MCP 2026's re-run model). Read §2.1 and §3 there for the MCP facts.
- [`docs/proposals/v2/blueprint/109-durable-execution.md`](../../proposals/v2/blueprint/109-durable-execution.md)
  — ADR 109, "memoize-and-re-drive, not replay". Status: Proposed.
- [`docs/proposals/v2/execution-resume.md`](../../proposals/v2/execution-resume.md) — the crash
  re-drive, which **is built** (§4.6 below).
- [`docs/proposals/v2/blueprint/115-tasks-as-the-background-primitive.md`](../../proposals/v2/blueprint/115-tasks-as-the-background-primitive.md)
  — ADR 115, tasks as the way a tick stops blocking. Status: DRAFT.

---

## 1. The question

Should an **execution** (one user message → model response, possibly many ticks) be a
**resumable state machine over durable state** instead of a **live fiber** that has to stay
alive across every wait? Concretely: when a tool asks the user something (an elicitation) or
needs a confirmation, the execution would end, record the pending ask, and the user's next
request — carrying the answer — would pick the execution up where it stopped. The reference
designs are Temporal / Restate (durable execution) and Orleans (virtual actors).

And: does that negate the actor design, or complete it?

**Short answer (judgement, moderate-high confidence).** It is the right direction, and most of
it is already built: the crash re-drive (`resumeExecution`) is exactly "pick an execution up
from durable state", ADR 109 already chose re-run-with-memoized-results over continuation
capture, and three of the four ask kinds wait at points where no user code is mid-flight. What is
missing is a deliberate **suspend** exit (today the only way an execution leaves its fiber
without finishing is a crash), durable keys for asks, and durability of the in-progress tick.
It does not negate the actor design; it is what turns the session into a _virtual_ actor —
today a waiting session is an actor that is forbidden from deactivating.

---

## 2. What an execution is today

### 2.1 One sentence

An execution is **one Effect fiber** running the `loop:run-execution` command body
(`loop-executor/src/harness.ts:429`), launched by `session.send` through
`runExecutionCore` (`session/src/harness.ts:3508`), that loops `loop:tick` commands in-fiber
until a stop condition, and whose only durable footprint _while running_ is the session record
(`status`, `currentExecutionId`) and whatever the timeline has appended so far.

### 2.2 Launch (`session.send`)

1. **Admission.** `sendBody` (`session/src/harness.ts:3381`) resolves the busy mode:
   `onBusy` defaults to `"queue"` for structured-output sends and `"steer"` otherwise
   (`:3413-3416`). Queue waits for full quiescence (`:3428`, a live promise). Steer joins the
   running execution: messages go onto an **in-memory** `_steerQueue` (`:3475`) and the caller
   gets the in-flight handle back. Only one execution runs per session at a time — the
   `_handleReservation` is the lock (`:3442-3480`).
2. **Reservation + identity.** `runExecutionCore` takes the reservation synchronously, mints
   `exec:<ulid>` unless it is a resume (`:3556`), and builds the settle chain.
3. **Input append.** User messages are appended to the timeline at once, stamped with the
   execution id (`:3650-3652`) — skipped on a resume.
4. **Durable start.** `bumpExecutionCount` → `setCurrentExecutionId` → `setStatus("running")`
   (`:3671-3676`); `setStatus` is a write-through to the session store
   (`session/src/session-state.ts:451-455`).
5. **Handle.** `createSessionExecutionHandle` (`:3683`) — `result` promise, `events()` /
   `readable()` stream, `abort()` (spec `protocol/session-harness.ts:589-616`). `abort` first
   aborts spawned children, then `loop.abort`.
6. **Run.** The loop's `fx.runExecution` is composed inside `withScope` (execution-scoped tools,
   `:3714`), wrapped in call-scoped middleware (lifecycle forwarders, model interceptors, tree
   guards, telemetry), pinned to the session's bus with `withEmissionBus` (`:3871`), and run on
   the telemetry runtime. `startTickIndex` is passed only on a resume (`:3824`).
7. **Settle.** When the loop terminal arrives: undrained steers are re-sent on success or dropped
   on cancel; a non-success cancels spawned children (`:3906-3913`); the timeline gets a turn
   **boundary** record with outcome, stop cause, usage, cost (`:3932-3970`); then the **flush
   barrier** (`:3975`) — the first point at which everything the execution appended is
   guaranteed durable. Finally the `.finally` clears the reservation, clears a matching
   interruption mark, and writes `idle` (or `failed` on a flush failure) (`:3590-3630`).

### 2.3 One tick (`loop:tick`, `tickBody`, `loop-executor/src/harness.ts:1053-1789`)

| #   | Step                                                                                                                                                                                                               | Code                                             | Where the result lives                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | `tick-start` event                                                                                                                                                                                                 | `:1066-1073`                                     | stream only                                                                                                                                                 |
| 1   | **Render** the tree, sync tree-declared tools into the registry, re-render once if the model-visible tool set changed                                                                                              | `:1094-1124`                                     | compiler mount (memory); tools registry (memory)                                                                                                            |
| 2   | **Resolve the step model** via the interceptable `model:resolve`; re-render once if it differs from the assumed model                                                                                              | `:1137-1160`                                     | fiber-local `stepModel`; `inFlight` map                                                                                                                     |
| 2b  | Compile the model-visible tool list (`compileForTick`), apply `allowedTools`, inject the structured-output terminal tool                                                                                           | `:1175-1228`                                     | fiber-local                                                                                                                                                 |
| 3   | **Model call** — streaming by default: `project` → `executeStream` (deltas emitted as `model` events) → `normalize`; or non-streaming `run`                                                                        | `:1304-1388`                                     | fiber-local `executorTerminal`; journal terminal of `model:generate_stream:<exec>:<tickId>` (`model-executor/src/language-model-executor.ts:312,1406-1414`) |
| 3b  | Price the tick                                                                                                                                                                                                     | `:1399-1418`                                     | fiber-local                                                                                                                                                 |
| 4   | **Tool dispatch** — every tool call concurrently (`toolConcurrency`, default unbounded), each through `tool:dispatch` keyed `tool:dispatch:<toolCallId>`                                                           | `:1512-1650`                                     | fiber-local `tickToolResults`; journal terminal per dispatch                                                                                                |
| 5   | **Apply** — `applyExecutorResult` appends **one assistant entry** (output incl. `tool_use` blocks, usage, cost, model, `executionId`/`tickId`/`tickIndex`); `applyToolResults` appends one `tool` entry per result | `:1699-1718`; session `:4244-4290`, `:4341-4370` | **timeline** (write-behind by default)                                                                                                                      |
| 6   | Build `TickResult`; `shouldContinue` = "the model asked for tools"                                                                                                                                                 | `:1748-1789`                                     | returned                                                                                                                                                    |
| 7   | Command settles; the session's `onAfterLoopTick` hook settles the tree and runs `useOnTickEnd` effects in-cascade                                                                                                  | `:1781-1789`                                     | tree (memory)                                                                                                                                               |

Then, **outside** the tick command, in `runExecutionBody`:

| #   | Step                                                                                                                                                                                                                                        | Code                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 8   | Canceled or vetoed terminal → stop, no decide                                                                                                                                                                                               | `:594-605`                       |
| 9   | Failed terminal → decide may force a retry, bounded by `maxConsecutiveFailedTicks`                                                                                                                                                          | `:616-640`                       |
| 10  | **Decide** — `notifyTickEnd` → session `notifyLifecycleFx` folds gates (`handleTickEndFx`), tree `stop`/`continue` requests, compaction, **steer drain** (appends queued steers), steering detection, tick-failure policy into one decision | `:711-722`; session `:2401-2486` |
| 11  | Two-tier resolution: structured answer delivered > stop > continue > the loop's own `shouldContinue`; `maxTicks` caps                                                                                                                       | `:726-783`                       |
| 12  | Loop back to step 0 or break                                                                                                                                                                                                                | `:519`                           |

After the loop: an optional **forced wrap-up tick** for a required structured answer
(`:808-890`), validation of structured output (`:886-915`), and the terminal:
`{ outcome: "canceled" | "succeeded", result }` (`:951-959`). Any uncaught failure becomes an
`ExecutionError` (`:986-1015`); `inFlight`/`aborted` are cleared on every exit (`:1019-1026`).

**The fact that matters most for this study (high confidence):** the assistant entry for tick N
is written **after every tool call of tick N has finished** (step 5 follows step 4). While a tool
waits for a person, the model's response that asked for the tool exists only in the fiber and in
the (in-memory) journal.

### 2.4 How an execution ends

| End                                      | `stopReason` (spec `data/execution-result.ts:216-224`) | Terminal                     | Boundary outcome                           |
| ---------------------------------------- | ------------------------------------------------------ | ---------------------------- | ------------------------------------------ |
| Model finished, no tool calls            | provider's (`end_turn`, …)                             | succeeded                    | succeeded                                  |
| Tick-end control stopped it (gate, tree) | `halted`                                               | succeeded                    | succeeded                                  |
| Structured answer delivered              | `output_delivered`                                     | succeeded                    | succeeded                                  |
| Tick budget spent                        | `max_ticks`                                            | succeeded                    | succeeded                                  |
| Model call failed, no retry              | `executor_failed`                                      | succeeded (with `stopCause`) | failed                                     |
| Guard veto on the tick                   | `vetoed`                                               | succeeded                    | vetoed                                     |
| `abort()` or caller signal               | `aborted`                                              | canceled                     | aborted                                    |
| `timeoutMs` elapsed                      | `timeout`                                              | canceled                     | aborted                                    |
| Structural failure (render, apply, …)    | —                                                      | `ExecutionError`             | per settle                                 |
| **Process killed**                       | none                                                   | none                         | none written; repaired on next open (§4.6) |

There is **no** `input_required` / `suspended` end. `input_required` exists only as a session
_status_ (spec `protocol/hook-bridges.ts:484-506`) set while the fiber is parked (§3.1).

### 2.5 Where each piece of execution state lives

| State                                                | Home                                                                                     | Durable?                                                                          |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Execution id                                         | session record `currentExecutionId`                                                      | yes, at start (write-through)                                                     |
| Acting identity                                      | record `currentExecutionActor`                                                           | yes                                                                               |
| Status                                               | record `status`                                                                          | yes (each `setStatus`)                                                            |
| Tick counter (`acc.ticks`)                           | fiber-local; seeded from `startTickIndex` on resume (`loop-executor/src/harness.ts:471`) | derivable: timeline `executionCursor` (`timeline/src/harness.ts:286-330,710-716`) |
| Tick id                                              | pure function `tick-<exec>-<index>` (`:479`)                                             | derivable                                                                         |
| User input                                           | timeline                                                                                 | yes (write-behind; guaranteed at flush)                                           |
| Model output of the **current** tick                 | fiber; journal terminal                                                                  | **no** on the default journal                                                     |
| Tool results of the **current** tick                 | fiber; journal terminal per dispatch                                                     | **no** on the default journal                                                     |
| Committed ticks (assistant + tool entries)           | timeline                                                                                 | yes                                                                               |
| Steer queue                                          | session memory (`:2464`: "LIVE, in-memory, nothing durable")                             | no                                                                                |
| Pending asks                                         | `RequestResponseRegistry` Deferreds in each harness                                      | no                                                                                |
| Abort controllers, timeout timer, `inFlight`         | loop / tool executor memory                                                              | no                                                                                |
| Usage rollup of the running turn                     | session memory `_executionRollup`                                                        | written into the boundary at settle                                               |
| Structured-output capture, consecutive-failure count | fiber-local                                                                              | no                                                                                |
| Tree component state, `use()` captures               | compiler mount                                                                           | no — regenerated at mount (checkpointing §3.2)                                    |
| Knobs, session state                                 | their stores (`CheckpointCapable`)                                                       | yes, at `persist` / per store policy                                              |
| Operation journal                                    | app-level `MemoryJournal({ capacity: 10_000 })` (`app/src/harness.ts:1296`)              | **no** unless the adopter injects one                                             |

### 2.6 The execution as a state machine today

```mermaid
stateDiagram-v2
    [*] --> Admitted: send (reservation, input appended)
    Admitted --> Running: setStatus(running) (durable)
    state Running {
        [*] --> Render
        Render --> ResolveModel
        ResolveModel --> ModelCall
        ModelCall --> Dispatch: tool calls
        ModelCall --> Apply: no tool calls
        ModelCall --> TickFailed
        Dispatch --> AskParked: tool asks a person
        AskParked --> Dispatch: answer / timeout / abort (same fiber)
        Dispatch --> Apply: all calls settled
        Apply --> Decide: assistant + tool entries appended
        TickFailed --> Decide
        Decide --> Render: continue
    }
    Running --> Settling: stop / max_ticks / halted / output_delivered / executor_failed / vetoed
    Running --> Settling: abort / timeout (canceled)
    Settling --> Idle: boundary + flush + status idle
    Settling --> Failed: flush failed
    Running --> Dead: process killed
    Dead --> Interrupted: next open, record says running, no boundary
    Interrupted --> Running: onInterruptedExecution = resume (re-drive from last committed tick)
    Interrupted --> Idle: drop (boundary aborted/interrupted written)
    AskParked --> DeadWhileWaiting: process killed
    DeadWhileWaiting --> Idle: next open, record says input_required — silently idle, no boundary
```

The last two transitions are the gap §3.3 documents.

---

## 3. Every wait that holds a live fiber

### 3.1 How a wait works (shared mechanism)

A harness calls `BaseHarness.request(channel, payload, { timeoutMs, signal })`
(`runtime/src/substrate/base-harness.ts:2256-2318`): it registers a Deferred under a fresh
correlation id, publishes `session:channel:<channel>` with `replyTo`, and awaits. An answer
arrives as an inbox `request-response` message that `dispatchMessage` resolves directly on the
in-memory registry; **an unknown correlation id is silently dropped**
(`base-harness.ts:2201-2213`). A timeout is armed only when `timeoutMs` is defined
(`request-response-registry.ts:127`). While any elicitation or client-tool call is outstanding,
the session folds bus events into `status: input_required` and back (`trackBlockedOnInput`,
`session/src/harness.ts:2923-2970`); that status is persisted.

The answer reaches the server through wire verbs that look the session up **live only**:
`session/respond_to_elicitation` and `session/respond_to_tool_call`
(`gateway/src/wire/session-extension.ts:382-404,440-452`) use `findSession`, which throws
`SessionNotFoundError` when no app in this process holds the id (`spec/src/wire/find-session.ts:49-61`).

### 3.2 Inventory

| Wait                                           | Where                                                               | What is suspended                                                                                                                                                           | Key of the ask                                                         | Timeout default                                                                                  | Cancel                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`ctx.elicit` in a tool handler**             | `elicitation/src/elicit-sugar.ts:294-333` → `elicitFx`              | the user's handler `Promise` (arbitrary closure: local variables, partial side effects), the `tool:dispatch` fiber inside `Effect.all`, the tick fiber, the execution fiber | random: `elicitation:elicit:<ulid>` (`elicitation/src/harness.ts:274`) | 5 min (`elicitation/src/harness.ts:108`)                                                         | **No signal threaded** — the sugar passes only `timeoutMs` (`elicit-sugar.ts:330-332`) and runs the op as a new fiber on the captured runtime (`:299-300`), so an execution abort does not settle the ask; it lingers until timeout or harness close (`elicitation/src/harness.ts:465`). Moderate confidence on the runtime effect. |
| **`tool:confirm`**                             | `tool-executor/src/harness.ts:1162-1212` → `confirmBody` `:740-821` | the dispatch fiber **before the handler runs** (handler invoked at `:1444`); only the already-evaluated `confirmationMessage` / `confirmationPreview` ran                   | deterministic: `tool:confirm:<toolCallId>` (`:289`)                    | annotation → dispatch input → executor default → else the elicitation's 5 min                    | dispatch abort signal threaded; a steer into the execution **declines** the pending confirmation (`declineOnSteer`, `:823-828`, `:781-789`)                                                                                                                                                                                         |
| **Client-run tool** (`requiresResponse: true`) | `tool-executor/src/harness.ts:1290-1345`                            | the dispatch fiber; **no server handler exists**                                                                                                                            | deterministic: `tool:client-call:<toolCallId>`                         | **none** unless `responseTimeoutMs` is set; on timeout `defaultResult` or `ToolCallTimeoutError` | dispatch signal threaded                                                                                                                                                                                                                                                                                                            |
| **Sandbox permission**                         | `sandbox/src/harness.ts:567-612`                                    | a sandbox read/write/exec inside a tool handler (same as `ctx.elicit`)                                                                                                      | random (it is an elicit)                                               | 30 s (`:199`)                                                                                    | no signal passed; "allow for session" answers live in an in-memory ACL (`:160`)                                                                                                                                                                                                                                                     |
| **Task waiting for input**                     | spec `tasks-harness.ts:200-245`; `task-elicit.ts`                   | the task's work promise; its elicit escalates up the ownership chain by `inbox.ask`                                                                                         | task id + escalation correlation                                       | escalation hop 24 h (`runtime/src/substrate/escalation-protocol.ts:55`)                          | task cancel / ttl                                                                                                                                                                                                                                                                                                                   |
| **Escalation from a spawned session**          | `session/src/harness.ts:3240-3262`                                  | the child's ask, forwarded as `inbox.ask` to `session:<parent>`                                                                                                             | `inbox.ask` correlation                                                | 24 h                                                                                             | —                                                                                                                                                                                                                                                                                                                                   |
| **Awaited sub-agent**                          | parent tool handler awaiting a child execution                      | the parent's handler and dispatch fiber; the child's whole execution                                                                                                        | child session id (random unless supplied)                              | none intrinsic                                                                                   | `executionAbort` fan-out (`session/src/harness.ts:3906-3913`)                                                                                                                                                                                                                                                                       |
| **Channel request** (`session.request`)        | `session/src/harness.ts:2918`, `channels.ts:105`                    | caller's fiber                                                                                                                                                              | registry correlation                                                   | caller-supplied                                                                                  | caller-supplied                                                                                                                                                                                                                                                                                                                     |
| **Queued send** (`onBusy: "queue"`)            | `session/src/harness.ts:3428`                                       | the _sender's_ call, not an execution                                                                                                                                       | —                                                                      | none                                                                                             | —                                                                                                                                                                                                                                                                                                                                   |

Not waits: **gates** are tick-end continuation predicates evaluated in the decide fold
(`session/src/harness.ts:2428`); they hold the loop _open_ (another tick) but never park a fiber
on external input. The steer queue is in-memory state, not a wait.

### 3.3 What happens to a parked wait on restart, eviction, timeout

**Eviction: never.** `isEvictable` refuses any session with an in-flight execution
(`app/src/harness.ts:4154-4156`; `hasInFlightExecution` = reservation or persisted execution id,
`session/src/harness.ts:1479-1481`). A session waiting on a person holds its whole harness tree
in memory for as long as the ask is open — 5 minutes by default, forever for a client-run tool
without `responseTimeoutMs`. The LRU cap is therefore soft exactly when sessions wait
(`app/src/harness.ts:550-579`).

**Graceful shutdown:** `checkpointForShutdown` aborts the execution and waits for quiescence
(`app/src/harness.ts:4058-4065`) — the ask is cancelled, the turn commits an `aborted` boundary.
The question is lost, honestly.

**Process killed while waiting (high confidence, traced end to end):**

1. The record reads `status: "input_required"`, `currentExecutionId: <exec>`.
2. On the next open, `hydrate` adopts the record, then writes back `idle` with
   `currentExecutionId` wiped (`session/src/session-state.ts:387-405`).
3. `reconcileInterruption` acts on `running` **only** — "`paused`, `input_required` and
   `hibernated` are legitimate persisted waits, not crashes" (`app/src/harness.ts:2161-2167`) —
   pinned by `app/src/__tests__/interrupted-callback.spec.tsx:197-210`, which asserts no
   callback and no `interruptedExecutionId` for a seeded `input_required` record.
4. So: no interruption mark, no `onInterruptedExecution`, no re-drive, and — because
   `closeInterruptedExecution` runs only when `interruptedExecutionId` is set — **no boundary**
   for the execution.
5. The tick that asked never wrote its assistant entry (step 5 of §2.3 follows step 4), so the
   model's `tool_use`, its cost and its usage for that tick are gone; the timeline shows the
   user's message and nothing after it.
6. An answer that arrives later hits `findSession` → `SessionNotFoundError`, or, if the session
   has been re-opened, `dispatchMessage` → unknown correlation id → dropped.

The comment calls `input_required` a "legitimate persisted wait", but nothing in the tree can
resume such a wait — the persisted status is a label on a fiber that no longer exists. Tasks do
the honest thing for the same situation: a task record found `working` **or** `input_required`
with no reattachable executor is marked `interrupted` (`tasks/src/harness.ts:1267-1299`).
`waiting-requests.md` §6 recommendation and open question 2 raise the same point.

**Timeout:** each wait resolves with a failure the caller sees (`timeout` elicit result,
`ToolConfirmationTimeoutError`, `ToolCallTimeoutError` or `defaultResult`). The tool result is
an error, the model sees it next tick. Today's timeouts double as **resource bounds** — the only
thing that frees a pinned, non-evictable session.

---

## 4. Durable state that already exists

### 4.1 Timeline

Per execution: the user's input entries (stamped with the execution id they open), one
assistant entry per tick, one `tool` entry per tool result, steer entries at tick ends,
compaction summaries, and one turn **boundary** record (outcome, `stopCause`, `stopReason`,
usage, by-model, cost, target). The write policy defaults to **write-behind**
(`timeline/src/harness.ts:412`); `append` resolves before the store write and the guarantee is
the `flush()` barrier at execution end and close (`:777-810`). Folded on every append: an
`executionCursor(executionId)` = `{ lastTickIndex, boundary? }` (`:286-330`, `:710-716`) — the
coordinates the crash re-drive reads.

### 4.2 Session record

`status`, `currentExecutionId`, `currentExecutionActor`, `executionCount`, usage/cost,
`interruptedExecutionId`, `resumeAttempts`, plus identity (`principal`, `metadata`). Status is
written through on every transition; the counters ride the next status write
(`session/src/session-state.ts:451-455`, header `:64-70`).

### 4.3 Per-harness checkpoint

`CheckpointCapable.persist`/`hydrate` (`docs/proposals/v2/checkpointing.md` §3.2): timeline =
flush; knobs/state = flush their collection stores; tree-derived declarations regenerate at
mount. The hooks are deliberately blind to the trigger. Eviction = `snapshot` (persist fan-out) +
close as `hibernated`; resume = rebuild from the app recipe + record + `restore` (hydrate
fan-out) — one recovery path for evict, restart and crash (checkpointing §4).

### 4.4 Operation journal

Every operation appends `requested` / `before` / terminal events. `runOperation` consults
`lookupTerminal(opId)` before running a body and **replays the recorded terminal instead of
re-running** when one exists (`runtime/src/substrate/operation-runner.ts:368-372`). The memory
journal deduplicates on `(opId, phase)` and caches **every** terminal outcome — succeeded,
failed, vetoed, deferred — for lookup (`memory-journal.ts:230-243`).

Deterministic operation ids already in place:

| Op              | Id                                               | Source                                                            |
| --------------- | ------------------------------------------------ | ----------------------------------------------------------------- |
| execution       | `loop:execution:<executionId>`                   | `loop-executor/src/harness.ts:324`                                |
| tick            | `loop:tick:tick-<executionId>-<index>`           | `:289`, `:479`                                                    |
| model call      | `model:generate[_stream]:<executionId>:<tickId>` | `model-executor/src/language-model-executor.ts:300,312,1406-1414` |
| tool dispatch   | `tool:dispatch:<toolCallId>`                     | `tool-executor/src/harness.ts:271`                                |
| confirmation    | `tool:confirm:<toolCallId>`                      | `:289`                                                            |
| client-run tool | `tool:client-call:<toolCallId>`                  | `:1317` (inside the client path)                                  |

Random ids where memoization would be needed: `elicitation:elicit:<ulid>`
(`elicitation/src/harness.ts:274`), `ctx.run` steps (`runtime/src/substrate/ops.ts:79`), model
`project`/`normalize` (pure, harmless), and host dispatches from inside code mode (ADR 109
residual). A positional child-id mechanism exists and is **dormant** — the counter resets per op
but "nothing reads it yet" (`runtime/src/substrate/positional-op-id.ts:1-20`); no production
code calls `positionalOpId` or `nextChildIndex`.

No durable journal ships in this repo. `@agentick/cluster` declares a `DurableJournal` seam,
"out of scope for v2.0" (`cluster/src/journal.ts:1-11`). ADR 109 places the Postgres journal in
the adopter (nx-knowify).

### 4.5 Task records (ADR 68)

`TaskStatus` = `working | input_required | completed | failed | cancelled | interrupted`
(spec `tasks-harness.ts:39-67`). The record is the source of truth; `awaitingInput` flips
`working → input_required → working` around a live promise; orphan hydration marks unreattachable
`working`/`input_required` records `interrupted` (`tasks/src/harness.ts:1267-1299`). A finished
task can **wake** its session: a fire-and-forget inbox send to `session:<id>` that becomes a new
execution — and is **dropped** when the session is not live (`AddressNotFound`,
`tasks/src/harness.ts:820-845`). A handler may return a task handle that becomes a `task_ref`
result block (`tool-executor/src/harness.ts:1720-1733`); ADR 115's lazy promotion and mid-wait
detach are DRAFT.

### 4.6 The crash re-drive (built)

`reconcileInterruption` (`app/src/harness.ts:2157-2220`): a record adopted as `running` with an
execution id and **no boundary** on the timeline is marked interrupted
(`markInterruptedRecord`, `:4320-4335`), and the adopter's `onInterruptedExecution` decides
`resume | drop`. `resumeExecution(executionId)` (`session/src/harness.ts:2179-2208`) refuses if
busy or if the cursor has a boundary, re-reads the acting identity, and calls the **same**
`runExecutionCore` with `{ executionId, seedTickIndex: cursor.lastTickIndex }` — no input
append, no count bump. The loop continues ticks from `lastTickIndex + 1` under the same tick ids,
so with a durable journal the in-flight tick's model call and finished dispatches would replay
(ADR 109). Tested end to end in `app/src/__tests__/execution-resume.spec.tsx:117-190`.

### 4.7 The unused durable request layer

`PendingRequestStore`, `RequestResponder` (`track` / `resume` / `mintHandle` /
`resumeWithState`), `RequestStateCodec`, and `request({ durable })` exist on `BaseHarness`
(`base-harness.ts:380-389,2256-2411`). No production code uses any of it (verified again: no
`durable:` request outside `base-harness.ts` itself; no caller of `resume`, `mintRequestState`,
`resumeWithState` outside `runtime`). Full account in `waiting-requests.md` §3.2-3.3.

---

## 5. Determinism and replay — facts

1. **A tick is not deterministic.** The model call is the non-determinism; render is a function
   of durable state _plus_ non-durable state (component-local React state, `use()` captures,
   in-memory registries) — moderate confidence that a re-render after deactivation can differ
   from the original for trees that keep component-local state.
2. **Where a model response is persisted:** only (a) the assistant timeline entry, written after
   the tick's tools finish, and (b) the journal terminal of the model op. On the default
   `MemoryJournal`, (b) does not survive a restart, and (a) does not exist for a tick that was
   mid-dispatch. So a crash re-drive today **re-calls the model** for the interrupted tick, which
   can return different tool calls with different ids (high confidence). ADR 109's fix is a
   durable journal.
3. **Memoization exists, keyed by op id, outcome-agnostic.** `lookupTerminal` replays any recorded
   terminal (§4.4). Consequence for any suspend design: if suspending writes a terminal under
   `loop:execution:<id>` or `loop:tick:<tickId>`, a resume through the same op id **replays the
   suspension instead of running** (high confidence, from `operation-runner.ts:368-372` and
   `memory-journal.ts:236-239`). Today's crash path never meets this because a killed process
   writes no terminal.
4. **`ctx.run` is journaled, not memoized** — stated in the spec (`spec/src/data/ops.ts:31-41`) and
   enforced by its random op id (`runtime/src/substrate/ops.ts:79`).
5. **Unsafe to re-run in a tool handler:** any non-idempotent external write before an ask (ADR
   109's audit: 8 of 21 knowify mutating tools are keyless creates); outbound messages;
   `ctx.tasks.submit` and spawns (duplicates); `ctx.state.update` with append semantics;
   sandbox `exec`; reads of time or randomness that change which asks happen and in what order.
   Safe: reads, absolute-state writes, progress and log emissions (duplicated, harmless).
6. **Nothing replays a handler today.** No code consumes a "hydrated" pending request, no code
   re-enters a handler with recorded answers, and the elicit op id is random by design ("no
   journal replay", `elicitation/src/harness.ts:220-228`).

---

## 6. Analysis

### 6.1 The core observation (judgement, high confidence)

The proposal is not a new engine. It is a **second trigger for a path that exists**:

- The crash re-drive already treats an execution as `(executionId, timeline cursor, record)` and
  re-enters the loop from durable state.
- ADR 109 already rejected deterministic replay in favour of memoize-and-re-drive, which is
  exactly option (a) in §6.4 below, and exactly MCP 2026's model (`waiting-requests.md` §2.1).
- The deterministic op ids for the execution, tick, model call, dispatch, confirmation and client
  call are already there.

What is missing is a **deliberate** way to leave the fiber (suspend), a durable record of _what_
the execution is waiting for, and the in-progress tick's durability.

### 6.2 The minimal resumable state machine

```mermaid
stateDiagram-v2
    [*] --> Running: send
    state Running {
        [*] --> Tick
        Tick --> Dispatch
        Dispatch --> Ask: a dispatch needs a person
        Ask --> Dispatch: answered within the live grace window
        Dispatch --> Tick: all settled, applied, decide = continue
    }
    Running --> Suspended: grace window elapsed (asks recorded, tick N partial state durable)
    Suspended --> Deactivated: evictable (no live fiber)
    Deactivated --> Running: answer arrives (activate, re-drive tick N, memoized)
    Suspended --> Running: answer arrives while still live
    Deactivated --> Expired: ask TTL
    Expired --> Running: re-drive with timeout answers (model sees the failure)
    Running --> Idle: stop (boundary + flush)
```

**New durable facts, and their keys:**

| Fact                                                              | Key                                     | Home (options)                                                                                                                                                                                         |
| ----------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The execution is suspended, not crashed                           | `executionId`                           | session record: `status: input_required` + `currentExecutionId` already persist; add a `suspendedAt` / attempt counter so reconcile can tell suspended from crashed-while-waiting                      |
| The model response of tick N (the `tool_use` blocks and call ids) | `model:generate_stream:<exec>:<tickId>` | (A) a durable journal (ADR 109), or (B) commit the assistant entry **before** dispatch so the timeline itself carries it                                                                               |
| Each finished sibling dispatch of tick N                          | `tool:dispatch:<toolCallId>`            | (A) journal terminal, or (B) per-result `tool` entry appended on completion                                                                                                                            |
| Each pending ask                                                  | `(executionId, toolCallId, askKey)`     | a pending-ask record — the dormant `PendingRequestStore` already has `{ correlationId, surface, payload, responses, round, expiresAt, consumedAt }`; or a task record in `input_required` (ADR 68/115) |
| Each answer                                                       | same key                                | the pending-ask record, or written as the **terminal** of the ask's op id so `lookupTerminal` returns it on re-drive                                                                                   |
| The re-drive attempt                                              | `executionId` + attempt                 | op ids for execution/tick need an attempt qualifier (§5.3), or suspension must not terminate those ops                                                                                                 |

`askKey` must be deterministic across a handler re-run. Two choices: positional (the n-th ask
in this dispatch — the dormant `positional-op-id.ts` mechanism) or named by the handler
(`ctx.elicit.text("budget", …)`). Named is robust to a branch that changes ask order; positional
silently mismatches when it does. **Recommendation: named, with positional as the fallback and a
loud mismatch error** (moderate confidence) — the same reason `waiting-requests.md` Option C
gives.

**(A) journal vs (B) timeline for tick N's partial state.** (A) changes nothing visible and is
ADR 109's chosen substrate, but makes suspension-across-restart depend on every adopter shipping
a durable journal (none ships in this repo), and the default journal evicts terminals under load.
Note that the app-level `MemoryJournal` _does_ survive session eviction inside one process, so
(A) gives in-process deactivation for free. (B) uses the store every deployment already has, and
makes the timeline the cursor ("an assistant entry with unpaired `tool_use` = dispatches owed"),
which also fixes the crash re-drive's model re-call — but it changes two invariants: the timeline
can hold an unpaired `tool_use` (render must never send it; the re-drive must complete the
owed calls _before_ rendering), and tool entries land in completion order unless held for call
order. **Judgement (moderate): (B) is the better long-term shape; (A) is the smaller first
step.** Either way the decision is the same one for crash and suspend — one recovery path.

### 6.3 Which waits can become "end + resume on input"

| Wait                      | Becomes resumable how                                                                                                                         | Re-runs user code?                                              | Verdict                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------- |
| `tool:confirm`            | Answer = terminal of `tool:confirm:<toolCallId>`; re-drive re-dispatches the call, confirm replays, the handler runs **once**, after approval | no (only `confirmationMessage`/`Preview`, which should be pure) | **clean** (high confidence)                                         |
| Client-run tool           | Answer = the tool result; write it as the terminal of `tool:dispatch:<toolCallId>` (or the client-call op)                                    | no handler exists                                               | **clean** (high confidence)                                         |
| `ctx.elicit` in a handler | Re-run the handler with answered asks memoized by key                                                                                         | yes — the prefix before the ask                                 | **conditional**: needs keyed asks + replay-safe prefix              |
| Sandbox permission        | Same as `ctx.elicit`; plus the learned session ACL must be durable or re-derived from the memoized answers                                    | yes                                                             | conditional                                                         |
| Task in `input_required`  | Already a durable record; the waiting _computation_ is the problem — same re-run constraint                                                   | yes (task work fn)                                              | conditional; ADR 115's ref delivery sidesteps it at the model level |
| Awaited sub-agent         | Parent suspends on the child's completion; child id must be stable (`parentExecutionId + toolCallId`, execution-resume §8)                    | parent handler prefix                                           | conditional; depends on `TODO(durable-spawns)`                      |
| Escalation hop            | Child suspends; the ask is recorded at the root with lineage; the answer is routed down                                                       | —                                                               | defer until the first two land                                      |

### 6.4 Two ways to resume a handler mid-ask

**(a) Re-run the handler, answered asks memoized by key.** The handler runs from the top on each
resume; each `ctx.elicit` whose key has an answer returns it immediately; the first unanswered
one suspends again. This is MCP 2026's model ("Handlers re-run from scratch on each retry",
`waiting-requests.md` §2.1), Restate's (journaled `ctx.run` steps and awakeables replayed on
re-invocation), Temporal's (workflow code replayed against event history, activities' results
read back, not re-executed), and ADR 109's. Cost: a handler with _k_ asks runs its prefix up to
_k_+1 times. Correctness depends on the prefix being replay-safe.

**(b) Checkpoint the handler's continuation.** **Not possible in JavaScript** for a `Promise` or
`async` function (high confidence): a suspended async frame, its closure and its pending
microtasks live in the engine heap and have no serialization. Generators do not help — a
suspended generator object is equally unserializable; it only makes the suspension _point_
explicit. Effect does not change this: a fiber's continuation stack and `FiberRef`s are in-memory
structures, not data. What Effect _does_ allow is writing a handler as an explicit sequence of
named steps, where each step's result is journaled and the "continuation" is just "which steps
have results" — which is (a) with better ergonomics, not (b). Every durable-execution system in
the JS ecosystem I know of (Temporal's TypeScript SDK, Restate's, Inngest, Effect's workflow
package) works by re-execution plus a memo journal, not by continuation capture (moderate-high
confidence on the external systems; this is from knowledge, not from fetched sources).

**Where re-run is unsafe and the idioms that make it safe:**

- **A memoized step:** make `ctx.run(name, fn)` memoize when given a key —
  op id `${dispatchOpId}:run:${name}` (plus an occurrence index for repeats) instead of
  `generateId()` (`runtime/src/substrate/ops.ts:79`) — and `lookupTerminal` does the rest. That
  is `ctx.once` without a new primitive; it reverses the explicit "journaled ≠ memoized" stance
  in `spec/src/data/ops.ts:31-41`, so it is a decision, not a fix. Temporal calls these
  activities; Restate calls them `ctx.run`.
- **Ask before you act:** gather every input first, then perform effects. A handler shaped this
  way re-runs only reads. Cheap to document; not enforceable.
- **Idempotency keys derived from `ctx.toolCallId`** (`spec/src/data/tool-handler.ts:90`) passed
  to external APIs — the residual ADR 109 already names for keyless creates.
- **Determinism inside the prefix:** no branching on `Date.now()` / random before an ask unless it
  is itself a memoized step.

### 6.5 The two-tier wait (judgement, moderate confidence)

Always ending the execution at an ask makes every confirmation cost a re-render and a re-drive,
and puts a store round-trip on the common case (a person who answers in seconds). The better
shape is Temporal's "sticky cache": keep the live fiber for a short grace window; on an answer
inside it, resolve in place exactly as today; when the window elapses (or on eviction pressure,
or shutdown), record the asks and **suspend** — release the fiber and let the session become
evictable. Both tiers resume through the same keys, so a late answer to a still-live fiber and an
answer to a deactivated session are the same message. This also gives timeouts back their
product meaning (how long a question stays open) instead of their current job (freeing memory).

### 6.6 Does this negate the actor design?

**Facts about the actor-ish design today:**

| Actor property        | Today                                                                                                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity              | session id; durable record keyed by it; principal on the record                                                                                                      |
| Mailbox               | inbox address `session:<id>` (task wake `tasks/src/harness.ts:836-840`; escalation `session/src/harness.ts:3256`) — **exists only while the harness is live**        |
| One message at a time | the `_handleReservation`; a second send queues or steers into the running turn (`session/src/harness.ts:3413-3480`)                                                  |
| Supervision           | `spawnPath` lineage, execution abort fan-out to children, `abortExecutionTree`                                                                                       |
| Activation            | `resumeSession` (rebuild + hydrate); the gateway takes the resume door for session-addressed dynamic verbs (`gateway/src/dynamic-commands.ts:173-189`)               |
| Deactivation          | eviction = checkpoint + close as `hibernated`; **refused while an execution is in flight**                                                                           |
| Location transparency | in-process registry walk (`find-session.ts`); no single-activation guarantee across nodes; stores are last-write-wins upserts (`spec/src/protocol/store.ts:123-140`) |

**Judgement (high confidence): it strengthens the actor design.** The current rule "an in-flight
session is never evicted" plus "waits are live fibers" means a session asking a question is an
actor that cannot deactivate — Orleans' classic anti-pattern of a long `await` inside a grain
call, which pins the activation. A resumable execution makes the session a proper **virtual
actor**: identity and state are durable, the activation is a cache, and the answer is just a
message that activates it. The closest existing model is a Restate _virtual object_: keyed,
one exclusive handler at a time, durable state, and a handler that **suspends** on an awakeable
while still holding the key's exclusivity.

**What a waiting session would be:** a durable record `{ status: input_required,
currentExecutionId, pending asks }`, a timeline whose cursor says where tick N stopped, no live
harness, and an address that activates it. It would still be _busy_ in the actor sense: a new
user message must either answer the pending asks, decline them (the existing `declineOnSteer`
behaviour already makes "the next message declines the confirmation" the rule for
confirmations), or queue.

**What must be added for the actor model to hold up:**

- **Activation on any message, not just wire verbs.** Task wakes to a non-live session are
  dropped today (`tasks/src/harness.ts:820-845`); answer verbs use the live-only `findSession`.
- **Single activation per session across nodes** — a conditional write on the record
  (`input_required → running` only if `currentExecutionId` matches) or a lease. The store
  protocol has no compare-and-set today; execution-resume.md pushes multi-node ownership into
  the adopter's callback.
- **Supervision of suspended children:** a suspended parent must still be able to cancel a
  child; the abort fan-out is an in-memory `AbortController` today (`:3906-3913`).

### 6.7 What this would delete or simplify, and what it adds

**Deletes / simplifies (judgement):**

- The `input_required`-crash hole (§3.3): a crashed-while-waiting execution becomes a suspended
  one with recorded asks, resumable instead of silently dropped.
- The eviction exception for waiting sessions; the soft-cap blowout under waiting load.
- Timeouts as memory bounds (5 min elicit, unbounded client calls) → TTLs as product policy.
- `trackBlockedOnInput`'s bus fold (`session/src/harness.ts:2923-2970`) → status derived from the
  durable pending-ask set.
- The four answer-delivery functions and two wire verbs (`waiting-requests.md` §3.1) → one
  "answer this key" path that writes a memo and activates the session.
- Either the dormant durable request layer becomes the pending-ask store, or it is deleted in
  favour of journal terminals + task records (`waiting-requests.md` Option A/B).
- The `steerable` parking map for `declineOnSteer` → a resolution rule applied when a message
  arrives for a suspended execution.

**Adds:**

- A `suspended` exit from the loop (a new stop reason or terminal) and a `SendResult` that says
  "waiting on asks [keys]"; the resumed run gets a new handle for the same execution id (as
  `resumeExecution` already does).
- Durability of tick N's partial state (§6.2, option A or B).
- Deterministic ask keys (named, positional fallback) — changes the elicit op id.
- Optional memoized `ctx.run` (the `ctx.once` idiom).
- Attempt-qualified op ids for execution/tick, or a suspension that does not terminate them.
- Activation on answer/wake; single-activation guard for multi-node.
- Tests: suspend → evict → answer → completes with the same `executionId`, no model re-call, no
  handler side effect duplicated; crash-while-suspended ≡ suspended.

### 6.8 Alternatives to resuming _the same_ execution

- **Model-level async (ADR 115):** the tool returns a `task_ref`, the execution ends normally, the
  task holds the ask in `input_required`, and the task's completion **wakes** a _new_ execution.
  No handler re-run, no suspend state in the loop — but the model sees a split turn ("I started
  it" / "it finished"), and confirmations do not fit (they gate the call itself). Right for long
  human work; wrong for confirmations (moderate-high confidence).
- **Status quo + honesty fix:** keep live waits, treat `input_required` found on open as
  interrupted (as tasks do) and let the crash re-drive re-ask. Smallest change; leaves memory
  pinning and the 5-minute bound in place (`waiting-requests.md` recommendation).

**Recommendation (moderate confidence):** land the honesty fix now (it is a few lines and the
current behaviour loses a model turn silently); then build suspension for **confirmations and
client-run tools first** — they need no handler re-run and cover the common case; then keyed
`ctx.elicit` re-run with memoized steps; keep ADR 115 for long-running human work.

---

## 7. Open questions for Ryan

1. **Same execution or new one?** Should an answered ask continue the _same_ execution (one turn
   in the timeline, one boundary) or start a new one that the model sees as a continuation? The
   first is this proposal; the second is ADR 115's wake.
2. **Tick N's partial state: journal (A) or timeline (B)?** (A) requires every deployment that
   wants restart-safe suspension to ship a durable journal; (B) changes the timeline invariant to
   allow an unpaired `tool_use` between ticks.
3. **Live grace window:** always suspend, never suspend, or a window (and how long)? Is
   "suspend on eviction pressure / shutdown" enough by itself?
4. **What does the user's next message mean while asks are pending?** Answer, decline-and-steer
   (today's confirmation rule), or queue? Per ask kind?
5. **Memoized `ctx.run`:** reverse the documented "journaled ≠ memoized" rule, or add a separate
   keyed form?
6. **Ask keys:** require a name on every `ctx.elicit` in a handler that can suspend, or accept
   positional keys with a mismatch error?
7. **Multi-node:** is single-activation per session a framework guarantee (compare-and-set on
   the record) or an adopter concern, as execution-resume.md currently says?
8. **The honesty fix:** treat a session reopened as `input_required` with no live ask as
   interrupted now, independent of the rest? (`interrupted-callback.spec.tsx:197-210` pins the
   opposite and would change.)

---

## 8. Evidence appendix

All paths are under `packages/` unless they start with `docs/`.

**Loop executor** — `loop-executor/src/harness.ts`: header tick sequence `1-63`; `loop:tick`
command + opId `284-301` (`:289`); `loop:run-execution` + opId `312-336` (`:324`);
`runExecutionBody` `429`; timeout `446-462`; resume seed `471`; `tickIdFor` `479`;
`execution-start` `514`; loop `519`; tick barrier `580-583`; canceled/vetoed `594-605`;
failed + retry `616-640`; decide `711-722`; continuation `726-783`; forced wrap-up `808-890`;
terminal `951-959`; error fold `986-1015`; cleanup `1019-1026`; `tickBody` `1053`; render
`1094-1124`; model resolve `1137-1160`; streaming gate `1304-1308`; stream phases `1324-1376`;
non-streaming `1379`; dispatch `1512-1650` (`fx.dispatch` `1542`, `Effect.all` `1645`); apply
`1699-1718`; `shouldContinue` `1748`; return `1789`. Spec: `RunExecutionInput`
`spec/src/protocol/loop-executor.ts:156`, `startTickIndex` `:255`; `LoopStopReason`
`spec/src/data/execution-result.ts:216-224`.

**Session** — `session/src/harness.ts`: `hasInFlightExecution` `1479-1481`; `resumeExecution`
`2179-2208`; `restoreBody` refuses in-flight `2241-2253`; decide fold `2401-2486` (gates `2428`,
steer drain `2460`, "LIVE, in-memory" `2464`); `channelsPort.request` `2918`;
`trackBlockedOnInput` `2923-2970`; escalation forward `3240-3262`; `sendBody` `3381`; `onBusy`
`3413-3416`; queue `3428`; steer join `3442-3480`; `runExecutionCore` `3508`; execution id
`3556`; settle `.finally` `3590-3630`; input append `3650-3652`; durable start `3671-3676`;
handle `3683`; `withScope` `3714`; `loop.fx.runExecution` `3763`; resume seed `3824`;
emission bus `3871`; child abort `3906-3913`; boundary `3932-3970`; flush `3975`;
`applyExecutorResultBody` `4244-4290`; `applyToolResultsBody` `4341-4370`.
`session/src/session-state.ts`: `clearInterruption` `332-340`; `takeAdoptedRecord` `345-353`;
`hydrate` `387-405`; `setStatus` `451-455`. Handle shape
`spec/src/protocol/session-harness.ts:589-616`. `SessionStatus`
`spec/src/protocol/hook-bridges.ts:484-506`.

**App** — `app/src/harness.ts`: eviction doc `550-579`; `MemoryJournal` default `1296`;
`resumeSessionBody` `2126-2139`; `reconcileInterruption` `2157-2220` (running-only `2161-2167`);
`checkpointForShutdown` `4058-4065`; `isEvictable` `4154-4156`; `closeInterruptedExecution`
`4299-4310`; `markInterruptedRecord` `4320-4335`. Tests:
`app/src/__tests__/interrupted-callback.spec.tsx:197-210`,
`app/src/__tests__/execution-resume.spec.tsx:117-190`.

**Timeline** — `timeline/src/harness.ts`: cursors `286-330`; write policy default `412`; append
`777-791`; flush `803-810`; `executionCursor` `710-716`.

**Runtime** — `runtime/src/substrate/base-harness.ts`: durable options `380-389`;
`dispatchMessage` drop `2201-2213`; `request` `2256-2318`; `resume` / `mintRequestState` /
`resumeWithState` `2382-2411`. `operation-runner.ts:368-372` (`lookupTerminal`).
`memory-journal.ts:230-243` (dedup, terminal cache), `411-416` (`lookupTerminal`).
`positional-op-id.ts:1-20` (dormant). `ops.ts:79` (random `ctx.run` id).
`request-response-registry.ts:127` (timeout only when set). `escalation-protocol.ts:55` (24 h).
Spec `spec/src/data/ops.ts:31-41` (journaled ≠ memoized). Store upsert-only
`spec/src/protocol/store.ts:123-140` (`put` `:133`).

**Elicitation** — `elicitation/src/harness.ts`: default timeout `108`; random op id `274`
(rationale `220-228`); form/url request `315-405`; teardown `465`.
`elicitation/src/elicit-sugar.ts:294-308` (`buildSessionElicit`), `325-333` (no signal).

**Tool executor** — `tool-executor/src/harness.ts`: dispatch opId `271`; confirm opId `289`;
`confirmBody` `740-821`; `parkForSteer` `823-828`; confirm call site `1162-1212`; client-run
relay `1290-1345`; handler invocation `1444`; `task_ref` `1720-1733`. Handler ctx
`spec/src/data/tool-handler.ts:90-91`.

**Model executor** — `model-executor/src/language-model-executor.ts:300,312` (op ids),
`1406-1414` (`modelOpId`).

**Sandbox** — `sandbox/src/harness.ts:160` (in-memory session ACL), `199` (30 s), `567-612`
(permission ask).

**Tasks** — spec `tasks-harness.ts:39-67` (FSM), `200-245` (`awaitingInput`, `elicit`);
`tasks/src/harness.ts:820-845` (`fireWake`, dropped when not live), `1267-1299` (orphans →
`interrupted`).

**Gateway** — `gateway/src/wire/session-extension.ts:382-404` (`respond_to_elicitation`),
`440-452` (`respond_to_tool_call`); `gateway/src/dynamic-commands.ts:173-189` (resume door);
`spec/src/wire/find-session.ts:49-61` (live-only lookup).

**Cluster** — `cluster/src/journal.ts:1-11` (`DurableJournal` seam, out of scope for v2.0).

**Docs** — `docs/proposals/v2/blueprint/109-durable-execution.md`;
`docs/proposals/v2/execution-resume.md` §3-§8; `docs/proposals/v2/checkpointing.md` §3.2, §4;
`docs/proposals/v2/blueprint/115-tasks-as-the-background-primitive.md`;
`docs/site/specs/waiting-requests.md` §2.1, §3, §6.

**Not verified:** the runtime behaviour of an execution abort on a pending handler-level
`ctx.elicit` (inferred from the missing signal and the detached fiber, not tested); whether a
replayed `model:generate_stream` terminal yields exactly the value the loop's streaming path
consumes (the loop composes `project`/`executeStream`/`normalize` separately); external-system
claims in §6.4 and §6.6 (Temporal, Restate, Orleans, Effect workflow) are from knowledge, not
fetched sources.
