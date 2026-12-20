# Where a parked tick is finished

Status: INVESTIGATION · 2026-12-12 · answers Decision 5 of `blueprint/117-parked-asks.md`. Worktree `feat/parked-tool-calls` at `7e08cb949` (lane next.247). Read-only: nothing here is built.

Paths are under `packages/` unless they start with `docs/` or `tools/`. Facts carry file:line. Judgements are marked **Judgement** with a confidence level.

## 1. The question

Blueprint 117 parks a tool call whose ask outlives its linger: the tick applies the assistant message and the finished calls' results, the run ends with no turn boundary, and the session is `input_required` with no fiber held. When the last open ask of that execution is answered, the parked calls have to run again (same `toolCallId`, same `tickId`), their results have to be applied, and the execution has to go on. The question is where that happens.

- **A. Continuation mode in the loop.** `resumeExecution` starts the loop at the parked tick in a mode that skips the model call and dispatches only the calls without results.
- **B. Outside the loop.** The session dispatches the parked calls through the tool executor itself, appends their results, then calls `resumeExecution` seeded at the next tick.
- **C. The tick as memoized steps.** A's placement, built differently: the tick body has no mode. Each of its steps asks whether it is already done for `(executionId, tickIndex)` and skips if so. A re-driven tick, whether after an answer or after a crash, takes the same path as a fresh one.
- **D. Finish outside, then start a new execution.** Named only to set it aside: Ryan decided on 2026-12-12 that "an answer continues the execution" (117 §Context), and D gives the answer a new execution id.

## 2. The tick today

### 2.1 Structure (facts)

An execution is the `loop:run-execution` streaming command, opId `loop:execution:<executionId>` (`loop-executor/src/harness.ts:316-337`). Its body is one `Effect.gen` fiber (`:429-1029`) that loops while `acc.ticks < input.maxTicks` (`:519`). `acc.ticks` is seeded from `input.startTickIndex ?? 0` (`:467-474`) and incremented before each tick (`:526`), so the first tick of a run is `startTickIndex + 1`. The tick id is the pure function `tick-<executionId>-<index>` (`:479`).

Each tick is the `loop:tick` command, opId `loop:tick:<tickId>` (`:286-303`), run in-fiber through `commandEffect` (`:581-584`). Its body, `tickBody` (`:1055-1793`), does, in order:

1. Emit `tick-start` on the run's sink (`:1082-1087`).
2. Render, sync compiler-bound tools into the registry, re-render once if the model-visible tool set changed (`:1093-1127`).
3. Resolve the step model through `input.resolveModel` (the interceptable `model:resolve`), re-render once if it differs from the assumed one (`:1142-1163`).
4. `compileForTick`, the `allowedTools` filter, structured-output strategy and terminal-tool injection (`:1178-1233`), config overlay (`:1266-1282`).
5. The model call: streaming `project` → `executeStream` → `normalize` (`:1307-1379`) or non-streaming `run` (`:1382-1390`). A non-success terminal returns early with no apply (`:1393-1397`).
6. Price the tick (`:1413-1442`); on the non-streaming path, synthesize model events (`:1448-1479`).
7. Dispatch every tool call concurrently: `Effect.all(toolCalls.map(dispatchOne), { concurrency })` (`:1648-1653`). `dispatchOne` (`:1515-1646`) emits `tool-dispatch-start`, calls `toolExecutor.fx.dispatch` wrapped in `Effect.either` (`:1544-1569`), and turns a Left into a failed `LoopToolResult` with the error text (`:1611-1645`). The structured-output terminal call is filtered out and given a synthesized result last (`:1503-1514`, `:1662-1681`).
8. Apply: `stateApplicator.fx.applyExecutorResult` appends one assistant entry (`:1702-1712`), then `applyToolResults` appends one tool entry per result (`:1713-1721`). The session's bodies stamp `executionId`, `tickId`, `tickIndex` into each entry's metadata (`session/src/harness.ts:4305-4350`, `:4402-4432`). `applyExecutorResultBody` also folds usage into `_executionRollup` and the session record, mirrors metrics, and bumps the runtime tick (`:4339-4347`). Every appended message gets a fresh id, `m_<generateId()>` (`:4534`).
9. Build the `TickResult` (`:1751-1783`). `shouldContinue` is "the model asked for tools" (`:1751`).

After the tick command settles (its `onAfterLoopTick` hook is the tree's tick-end settle, run in-cascade before the terminal), `runExecutionBody` maps a canceled or vetoed executor terminal to a stop (`:594-604`), lets the decide retry a failed one (`:617-639`), then runs the decide: `input.notifyTickEnd` under `withContext({ tickId })` (`:712-723`). The session's `notifyLifecycleFx` (`session/src/harness.ts:2455-2548`) evaluates gates against the `TickResult` (`:2474-2476`), drains tree and gate loop requests (`:2489`), runs compaction (`:2499`), drains the steer queue onto the timeline (`:2509`), and detects steering (`:2515-2517`). The loop emits `tick-end` and `tick` (`loop-executor/src/harness.ts:747-764`) and continues or breaks (`:766-786`). After the loop: the forced structured-output wrap-up tick (`:810-889`), output validation (`:898-917`), the terminal (`:953-961`), `execution-end` and `execution` events (`:966-984`).

The assistant entry is written after every call of the tick has settled (step 8 follows step 7). `docs/site/specs/execution-model.md` §2.3 states the same.

### 2.2 Hooks and policies around a tick (facts)

- `loop:run-execution` hooks: `onBeforeLoopRunExecution` / `onAfterLoopRunExecution` project to `execution-start` / `execution-end` (`session/src/lifecycle-projection.ts:142-152`).
- `loop:tick` hooks: `onBeforeLoopTick` is the awaited tree `tick-start` settle (`:153-166`); `onAfterLoopTick` is the awaited tree `tick-end` settle, which runs for succeeded and failed executor terminals (`:167-224`). Both are tier-2 middleware on the app-shared loop (`:330`).
- `tool:dispatch`, opId `tool:dispatch:<toolCallId>` (`tool-executor/src/harness.ts:265-279`). Its interceptor chain is tier 4 (call-scoped) first, then tiers 2 and 3, guards outermost (`docs/site/specs/asks-and-dispatch.md` §2.1 row 2). Tier 4 is attached per send: `withCallMiddleware([...lifecycle projection, ...model facade, ...tree interceptor forwarder, ...telemetry rungs 1 and 2], loop.fx.runExecution(...))` (`session/src/harness.ts:3798-3932`). The lifecycle projection's `onToolDispatch` is in that tier-4 list, tagged as a guard (`lifecycle-projection.ts:332-337`); it emits `tool-start` / `tool-end` only when `context.tickId` is set (`:241`). The tree interceptor forwarder carries `<ToolGate>` and `useGuardToolDispatch`.
- `tool:confirm`, opId `tool:confirm:<toolCallId>`, nested in the dispatch (`tool-executor/src/harness.ts:287-296`).
- Model hooks `onBefore/AfterModelGenerate[Stream]`, tier 4 (`lifecycle-projection.ts:305-318`).
- The session's `trackBlockedOnInput` fold flips `running` ↔ `input_required` on the `requested` / `terminal` phases of `elicitation:elicit` and `tool:client-call` ops for the session (`session/src/harness.ts:3002-3036`). Both flips are guarded on the current status; its docblock says "an execution that ends with asks still outstanding lands on `idle`" (`:2984-3001`).

### 2.3 Re-drive and memo today (facts)

- `resumeExecution(executionId)` refuses when closed or when the reservation is held, refuses when the timeline cursor has a boundary, and calls `runExecutionCore` with `{ executionId, seedTickIndex: cursor?.lastTickIndex ?? 0 }` and only `identity` from the send (`session/src/harness.ts:2214-2241`). `runExecutionCore` skips the input append and the execution-count bump on resume (`:3711-3712`, `:3726`) and passes `startTickIndex: resume.seedTickIndex` (`:3885`).
- `ExecutionCursor` is `{ lastTickIndex, boundary? }`: the highest `tickIndex` stamped on the execution's entries, and the outcome of its boundary if one exists (`spec/src/protocol/timeline-harness.ts:50-60`), folded per appended entry (`timeline/src/harness.ts:296-330`, read at `:710`).
- An op whose command declares an `opId` is memoized by default (`runtime/src/substrate/command-runner.ts:587`). A memoized op consults `journal.lookupTerminal(opId)` first and replays any recorded terminal instead of running (`runtime/src/substrate/operation-runner.ts:375-383`). Replay is outcome-agnostic: `failed`, `vetoed`, `canceled` and `deferred` replay as an `OperationOutcomeError` (`:661-678`). A failure on the body's error channel publishes a `failed` terminal; an `OperationVeto` / `OperationDefer` / `OperationReplace` publishes `vetoed` / `deferred` / `replaced` (`:429-435`, `:609-627`). There is no exit that leaves an op without a terminal.
- So `loop:execution:<id>`, `loop:tick:<tickId>`, `model:generate[_stream]:<exec>:<tickId>` (`model-executor/src/language-model-executor.ts:300,312,1406-1414`), `tool:dispatch:<callId>` and `tool:confirm:<callId>` are all memoized. `elicitation:elicit` has a random opId (`elicitation/src/harness.ts:274`).
- The loop, the compiler and the model executor use the app's journal (`app/src/harness.ts:1544`); a session's substrate journal defaults to the app's too (`:4091-4105`). The default journal is a `MemoryJournal` with a 10,000-event ring; a terminal is forgotten when its event is evicted (`runtime/src/substrate/memory-journal.ts:238`, `:249-263`). `@agentick/journal-ledger` keeps only memoized ops, one stream per op, and `lookupTerminal` is a head read from any process (`journal-ledger/src/journal.ts:1-12`, `:59`).

**Probe (fact, run 2026-12-12).** A `LoopExecutorHarness` over one `MemoryJournal` ran execution `exec-1` once (a scripted model answered "first"), then ran `runExecution` again with the same `executionId` and `startTickIndex: 1`, the model scripted to answer "second". The second call returned `succeeded`, `ticks: 1`, output "first": the first run's terminal, replayed, with no model call. `lookupTerminal("loop:execution:exec-1")` and `lookupTerminal("loop:tick:tick-exec-1-1")` both held `succeeded` terminals. This confirms the prediction in `docs/site/specs/execution-model.md` §5 point 3 and §6.2 ("op ids for execution/tick need an attempt qualifier, or suspension must not terminate those ops"). The crash re-drive tests never meet it because a killed process writes no terminal (`app/src/__tests__/execution-resume.spec.tsx:118-180`, `journal-ledger/src/__tests__/execution-resume.spec.tsx:68`).

### 2.4 The cursor after a park (fact, from 117 and the code above)

117 §Mechanism 5 applies the assistant entry and the finished siblings' results at park, both stamped `tickIndex: N`. The cursor then reads `{ lastTickIndex: N }` with no boundary. That is the same reading as "tick N completed and the process died before tick N+1". Today's `resumeExecution` seeds `N`, so the loop starts at N+1 with tick N's parked `tool_use` blocks unpaired.

### 2.5 Findings that hold for every option

These come from 117 itself, not from the choice between A, B and C, so they cost the same in each. They belong in the plan regardless.

1. **A park must not seal the ops it unwinds through** (fact from §2.3; the probe). If the parked dispatch publishes a `failed` terminal under `tool:dispatch:<callId>`, re-dispatching the call replays the failure. If the parked run publishes any terminal under `loop:execution:<id>`, `resumeExecution` replays it and nothing runs. That holds in-process (MemoryJournal, until eviction) and always on the ledger journal. 117 already says the park "is not a terminal, because a terminal is memoized by op id", but the operation runner has no such exit today (`operation-runner.ts:429-435`). **Judgement (high):** the runtime needs a fourth signal kind beside veto, defer and replace that ends an op with a recorded `parked` marker and no terminal, so `lookupTerminal` finds nothing and `findOrphaned` can tell a parked op from a crashed one. This matches the kernel's `step()`, which marks a parked step `parked`, not `done` (`tools/kernel/loop/step.ts:97-105`).
2. **The loop swallows a dispatch failure into an error result** (`loop-executor/src/harness.ts:1544`, `:1611-1645`). The park has to be told apart before `Effect.either` turns it into a `tool_result`. This is 117 §Mechanism 5's work.
3. **The lifecycle projection reports a parked dispatch as failed.** `onToolDispatch` catches any non-`OperationSignal` error as `tool-end: failed` plus an `error` event (`lifecycle-projection.ts:284-296`). It needs a parked branch.
4. **The session settle has no parked arm.** A run that resolves goes to `endTurn` and `setStatus("idle")` (`session/src/harness.ts:3993-4036`, `:3667-3670`); one that rejects writes a `failed` boundary (`:4121-4139`).
5. **A parked session is not evictable as written.** `hasInFlightExecution` is the reservation OR `runtime.currentExecutionId() !== null` (`:1514-1516`), and `isEvictable` reads it (`app/src/harness.ts:4146-4148`). If the parked execution id stays in `currentExecutionId` (which 117 needs, to persist "input_required with the execution id"), the session never passivates.
6. **`resumeExecution` drops the send's directives.** It passes only `identity` (`session/src/harness.ts:2235-2240`), so `tools` (execution-scoped, bound by `withScope` only for the run, `:3775-3780`), `allowedTools`, `output`, `responseFormat`, `maxTicks`, `timeoutMs`, `toolConcurrency`, `connectionId`/`clientId` and `telemetry` are gone on the re-drive. A parked call to an execution-scoped tool comes back as `ToolNotFoundError` in every option. The live `output` schema is not serializable at all. The kernel VERDICT names this ("resume stops dropping the send's directives", `tools/kernel/VERDICT.md:262`).
7. **The turn's usage rollup is in memory** (`_executionRollup`, `session/src/harness.ts:4339-4347`), so after an eviction the final boundary carries only the resumed attempt's usage. The kernel folds the boundary's usage from timeline entries instead (`tools/kernel/loop/drive.ts:216-231`).
8. **Rehydrate does not know a parked session.** `reconcileInterruption` acts on `running` only (`app/src/harness.ts:2162-2170`). This is 117 §Mechanism 10.

## 3. Option A: continuation mode in the loop

`RunExecutionInput` gains a continuation marker for tick N. The first tick of the run is N. It skips the model call, takes tick N's output from the timeline, dispatches only the calls without a result, applies their results, and continues.

### 3.1 The tick's steps (point 1)

Facts: the loop has no read access to the timeline. `RunExecutionInput` carries a write-only `stateApplicator` and resolvers (`spec/src/protocol/loop-executor.ts:156-330`). So A needs either a read port supplied by the session (the shape of `resolveRenderContext`), or the session reads tick N's output in `resumeExecution` and passes it in. The second contradicts `resumeExecution`'s own rule, "coordinates, never entries" (`session/src/harness.ts:2205`).

What runs, what is skipped, and what would be wrong (judgements, high confidence unless marked):

| step                                      | in A                            | why                                                                                                                                                                                                                                                                         |
| ----------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tick-start` event                        | runs                            | the resumed handle is a new stream; its client should see tick N resume                                                                                                                                                                                                     |
| render + tool sync                        | should run                      | tree-declared tools are bound at mount (`settleTree`, `session/src/harness.ts:1416-1428`), but a tree whose tools depend on state rebinds them only here. The kernel made the same call: "render on memo hit … to rebind tool handlers" (`tools/kernel/VERDICT.md:170-171`) |
| `model:resolve`                           | optional                        | nothing is generated; it feeds only the boundary's `target`. Moderate                                                                                                                                                                                                       |
| `compileForTick`, terminal-tool detection | must run on the memoized output | the structured-output capture is fiber-local (`loop-executor/src/harness.ts:501-507`) and is lost at park. Skipping it after a park that included the terminal call ends in a forced wrap-up or `StructuredOutputIncomplete`                                                |
| model call                                | must be skipped                 | a second call costs money and returns different tool ids                                                                                                                                                                                                                    |
| pricing / usage fold                      | must be skipped for tick N      | it was folded when the model ran; folding the memoized result again double-counts (`:659-661` per run, `session/src/harness.ts:4339-4344` per record)                                                                                                                       |
| dispatch of finished siblings             | must be skipped                 | their results are on the timeline; a re-dispatch either replays a terminal (in-process) or runs the handler twice (after a restart)                                                                                                                                         |
| dispatch of parked calls                  | runs                            | the point of the exercise                                                                                                                                                                                                                                                   |
| `applyExecutorResult`                     | must be skipped                 | a second assistant entry with a fresh id (`:4534`), a second record usage fold, a second `bumpTick`                                                                                                                                                                         |
| `applyToolResults`                        | only for the calls finished now | siblings are already applied                                                                                                                                                                                                                                                |
| `onAfterLoopTick` settle, decide          | must run once for N             | the decide drains steers, evaluates gates on `TickResult.toolResults` (`gates/src/descriptor.ts:160-168`), compacts                                                                                                                                                         |

### 3.2 Hooks and policies (point 2)

Facts: the re-dispatch goes through `dispatchOne` → `toolExecutor.fx.dispatch` inside `loop.fx.runExecution`, so all three interceptor tiers apply, tier 4 included (`session/src/harness.ts:3798-3932`). Guards are re-evaluated (`asks-and-dispatch.md` §2.1 row 2 comes after row 1, the memo). `tool:confirm` replays its approval from the journal while the terminal is in it, and asks again after a restart or an eviction from the ring (§2.3 facts).

Judgements:

- A developer's `onToolDispatch`, `<ToolGate>`, `guards.toolDispatch`, `useOnToolStart/End` and telemetry enrichment see the finished call exactly as they see any loop dispatch, with the same `tickId`. High.
- `onBeforeLoopTick` (the tree's `useOnTickStart`) fires a second time for tick N, once per attempt. If the parked attempt exits `loop:tick` with a failure-channel park signal (§2.5 point 1), `onAfterLoopTick` does not run at park, so tick N gets exactly one tick-end, at completion. Hooks see one `tickId` started twice and ended once. Whether that is acceptable, or whether `TickInput` should carry an attempt number, is a question for Ryan. Moderate.
- `onBefore/AfterLoopRunExecution` fire per attempt, so `useOnExecutionStart` sees one execution id twice. The crash re-drive already does this. High.
- `useOnTickEnd`, gates and the steer drain see tick N's completed `TickResult`. Medium-high: the result should carry every call of tick N (siblings read back plus the ones finished now), or a `stopWhen(tool)` gate misses a sibling that finished before the park.

### 3.3 Re-drive and memo (point 3)

Facts: the continuation tick reuses `tick-<exec>-<N>` and therefore `loop:tick:<tickId>`; the probe shows that opId replays if the parked attempt sealed it. `resumeExecution` would seed `N-1` plus the continuation marker when tick N has calls without results, and `N` otherwise. The cursor today cannot say which (§2.4).

Judgements:

- A needs §2.5 point 1 (unsealed park) at three levels, dispatch, tick and execution, or attempt-qualified opIds for the tick and the execution. High.
- The cursor needs the open calls at `lastTickIndex`: `tool_use` ids in tick N's assistant entry with no tool entry for them. That is a fold of the same kind as the pending-asks fold in 117 §Mechanism 1, added in `foldLogIndexes` (`timeline/src/harness.ts:296-330`). It is "one missing column", not a new axis. High.
- The crash path can reuse A: a crash during the finishing attempt leaves the record `running`, the cursor at N, open calls → `reconcileInterruption` → `resumeExecution` → continuation at N. Without that, the same crash starts at N+1 with a dangling `tool_use`, which the provider rejects. For a crash re-drive the continuation must apply the orphan rule to a call with no result: re-run if re-run safe, otherwise a synthetic "interrupted" result (`docs/proposals/v2/from-the-log-up.md` §3, `tools/kernel/loop/drive.ts:380-396`). High that this is needed; moderate on the exact rule.
- A crash during the original tick N (before the park) is unchanged by A: the assistant entry is not yet written (§2.1 step 8), so the cursor reads N-1 and the re-drive calls the model again. High.

### 3.4 Busy rules and status (point 4)

Facts: `resumeExecution` takes the reservation synchronously through `runExecutionCore` (`session/src/harness.ts:3587-3604`), before any dispatch. While it is held, a default `send` steers: it joins the handle, enqueues its messages, and calls `toolExecutor.steer` (`:3501-3546`); the queue drains in the decide after tick N's results are applied (`:2509`). A `queue` send waits for `whenQuiescent` (`:3489`, `:1549-1555`). `hasInFlightExecution` is true, so the session is not evicted mid-finish. `handle.abort` reaches `loop.abort`, which fires the execution signal every re-dispatched handler carries (`:3750-3757`, `loop-executor/src/harness.ts:377-395`).

Judgements:

- A send mid-finish behaves as it does mid-tick today, and the `tool_use`/`tool_result` adjacency the steer queue protects holds. 117's supersede applies to asks that are open; mid-finish, the asks are answered, so a send steers. If a re-run raises a new ask that is still lingering, 117 §Mechanism 7's lingering arm applies. High.
- Two answers racing to trigger the re-drive: the second `resumeExecution` throws `SessionBusyError` (`:2218-2222`). The answer path should treat "a re-drive of this execution is already running" as success, not an error. High.

### 3.5 Tracing (point 5)

Judgements (moderate-high): the trace holds two `loop:command:run-execution` spans for one `executionId` (attempt 1 ends parked, attempt 2 continues), each with its `loop:command:tick` children. Tick N appears in both, with the same `tickId` and the same `tick.index` attribute (`loop-executor/src/harness.ts:345-354`). The finished calls' `tool:command:dispatch` spans nest under tick N in attempt 2, and their timeline entries carry `executionId`, `tickId` and `tickIndex: N` like their siblings'. A replayed or skipped model step emits no span (the memo is checked before `withOperationSpan`, `operation-runner.ts:375-383` vs `:455`). Nothing links the two attempts' spans except the shared ids; a span link would be cheap. The journal shows one `requested` per opId across attempts, because both journals dedupe `(opId, phase)` (`memory-journal.ts:90-95`, `journal-ledger/src/journal.ts:1-8`).

### 3.6 Several parked calls, re-park, siblings (point 6)

Judgements (high unless marked):

- Two parked calls, one answered first: the re-drive waits for the execution's pending asks to reach zero (117 §Mechanism 6). The waiting is the same in every option.
- A re-run that raises a second ask and parks again: the continuation tick meets a park exactly as the original tick did. It applies what finished, writes nothing for the re-parked call, and ends the run parked; the cursor stays at N with one open call. The park logic exists once, in the loop.
- Siblings that finished before the park are on the timeline and are skipped. Their results stay ahead of the late results; nothing can sit between them, because a send to a parked session supersedes first (117 §Mechanism 7) and ask entries are not `message` entries, which the renderer drops.
- Tool-set drift (moderate): if the re-render no longer declares the parked call's tool, the dispatch fails `ToolNotFoundError`. The kernel pinned the same limit ("code is not data", `tools/kernel/VERDICT.md:138-141`).

### 3.7 Blast radius (point 7)

Rough sizes beyond §2.5, which every option pays (judgement, moderate):

- `loop-executor/src/harness.ts`: a continuation branch in `tickBody` that substitutes the memoized output for steps 5 and 6, filters `toolCalls` by the open-call set, skips `applyExecutorResult`, and applies only new results; a park exit from `tickBody` and `runExecutionBody`. About 120–180 lines.
- `spec`: a continuation field and a tick-memo read port on `RunExecutionInput` / `TickInput`; open calls on `ExecutionCursor`. About 40 lines.
- `session`: supply the read port; `resumeExecution` picks the seed from the cursor's open calls. About 50 lines.
- `timeline`: the open-call fold and its conformance cases (`timeline/src/conformance.ts:567-610`). About 40 lines.
- `defineLoop` (`loop-executor/src/define-loop.ts`): a custom loop has to honour the marker or cannot finish a parked tick. That needs a doc line and a conformance case in `spec-conformance/src/loop-executor.ts`, which has 5 cases today.

Tests that pin current behaviour and would change or grow: `loop-executor` `characterization.spec.ts` (ordering and dispatch-event cases, `:438`, `:754`, `:794`), `tick-command.spec.ts` (hook counts per tick, `:181-231`), `no-dangling-tool-use.spec.ts` (a park is the one sanctioned unpaired state), `telemetry-parity.spec.ts`; `app` `execution-resume.spec.tsx` and `interrupted-callback.spec.tsx` (crash during the finish); `journal-ledger` `execution-resume.spec.tsx` (park and answer over a ledger journal); session busy-rule suites (`app/src/__tests__/steer-during-confirmation.spec.tsx`, `session/src/__tests__/execution-handle-fanout.spec.ts`).

### 3.8 Fit with the target (point 8)

**Judgement (moderate-high):** as a mode ("if continuing, skip these steps"), A is a branch the target deletes. The target re-runs the tick and lets each step's memo decide (`from-the-log-up.md` §3; `tools/kernel/loop/drive.ts:262-316`, where `render:<tick>`, `model:<tick>` and `tool:<tick>:<callId>` are each a `step()`). If A's branch is written as memo checks instead, it becomes C.

## 4. Option B: outside the loop

The session reads tick N's open calls, dispatches them through `toolExecutor.fx.dispatch` with `context: { via: "model", executionId, tickId, tickIndex }`, appends their results through `applyToolResultsFx` stamped tick N, then calls `resumeExecution`, which seeds N and starts at N+1.

### 4.1 The tick's steps (point 1)

Facts: nothing of tick N runs in the loop again: no render, no `compileForTick`, no `onBefore/AfterLoopTick`, no decide for N. The loop resumes at N+1 with today's `resumeExecution` unchanged, apart from §2.5 points 1 and 6.

Judgements:

- B skips the render, so tree-declared tools bound only by a render are not bound. Tools bound at mount are (`session/src/harness.ts:1416-1428`). Moderate.
- The decide for tick N never runs over the late results: gates do not see them (`gates/src/descriptor.ts:160-168` reads `TickResult.toolResults`), and a tree `stop` effect cannot react to them. Calling `notifyLifecycleFx` from the session with a synthesized `TickResult` is possible but repeats the loop's step 9 outside it. High.
- The structured-output capture cannot be rebuilt: B never re-runs the code that finds the terminal call (`loop-executor/src/harness.ts:1507-1514`), so a park in a tick that also carried the terminal call ends the resumed run in a forced wrap-up. High.

### 4.2 Hooks and policies (point 2)

Facts: the session's own `toolExecutor.fx.dispatch` call runs the tier-2 and tier-3 interceptors registered on the tool executor and inherited from the app. Tier 4 is attached only around `loop.fx.runExecution` (`session/src/harness.ts:3798-3932`). Tier 4 carries the lifecycle projection's `onToolDispatch` (`lifecycle-projection.ts:332-337`), the tree interceptor forwarder (`<ToolGate>`, `useGuardToolDispatch`), the model facade interceptors and both telemetry rungs. The same call also loses `withEmissionBus(this.bus, …)` (`:3932`) and the telemetry runtime (`:3933`) unless B wraps them again.

Judgements:

- As written, B bypasses `<ToolGate>` and `useGuardToolDispatch` for the finished calls. A tree guard that would veto the call does not see it. This is a policy hole, not just an observability gap. High.
- `useOnToolStart/End` never fire for the finished calls, and the handle's stream never gets `tool-dispatch-start/end` or `tool-dispatch` for them, because those come from the loop's `dispatchOne` (`loop-executor/src/harness.ts:1536-1601`) and no handle exists before `resumeExecution`. High.
- B can rebuild the tier-4 stack by sharing a helper with `runExecutionCore`. It then owns a second copy of the composition the loop gets for free, and every future tier-4 seam has to be added in two places. Moderate-high.

### 4.3 Re-drive and memo (point 3)

Facts: B's dispatch uses `tool:dispatch:<callId>`, the same opId the parked attempt used. B's `resumeExecution` call uses `loop:execution:<id>`, which the parked attempt ran. Both replay unless the park left them unsealed (§2.5 point 1). B does not re-enter tick N, so `loop:tick:<tickId>` may stay sealed.

Judgements:

- B cannot reuse the crash path. A crash during B's dispatch leaves the record however B left it. If B set `running`, `reconcileInterruption` calls `resumeExecution`, which starts at N+1 with a dangling `tool_use`. So B needs a second entry in reconcile that runs B's dispatch first, which is a second recovery path, the shape `execution-resume.md` §2 and §4 rejected. High.
- The cursor still needs the open-call fold, for B to know what to dispatch and for the crash case. High.

### 4.4 Busy rules and status (point 4)

Facts: between the answer and `resumeExecution`, B holds no reservation unless it takes one. `runExecutionCore` takes it, and `resumeExecution` refuses when it is held (`session/src/harness.ts:2218-2222`). `session.abort` delegates to the live handle (`:1617-1623`); there is none during B's dispatch.

Judgements:

- Without a reservation, a `send` arriving mid-dispatch starts a fresh execution. Its first render projects tick N's unpaired `tool_use` (117's supersede covers open asks, and these are answered), and B's later `resumeExecution` throws `SessionBusyError`. High.
- An eviction sweep can close the session mid-dispatch, because `hasInFlightExecution` is false once the parked execution id is excluded (§2.5 point 5). High.
- Fixing both means B takes the reservation, the `_settled` deferred, the status flip and an abort controller before dispatching, and hands them to `runExecutionCore`. That is `runExecutionCore`'s preamble moved ahead of the loop: B converges on A's placement while keeping a second dispatch path. High.

### 4.5 Tracing (point 5)

Judgement (moderate-high): the finished calls' dispatch spans parent under whatever op delivered the answer (`session/respond_to_elicitation` or the activation), not under tick N. Their envelopes can carry `executionId` and `tickId` if B passes them, and their timeline entries can be stamped `tickIndex: N`, so a timeline reader sees a coherent tick. A trace viewer sees tick N's results produced outside tick N and outside any run-execution span. The resumed run's first tick span is N+1.

### 4.6 Several parked calls, re-park, siblings (point 6)

Judgements (high): B has to implement the park a second time. A re-run handler that raises a new ask and parks inside B's dispatch must be caught in the session; B then applies what finished, leaves the re-parked call open, keeps `input_required`, and does not call `resumeExecution`. The loop has the same logic for the original park. Siblings are skipped by the same open-call fold as in A.

### 4.7 Blast radius (point 7)

Rough sizes beyond §2.5 (judgement, moderate): `session/src/harness.ts` gets an out-of-loop dispatch path, a reservation-holding variant of `runExecutionCore`, the tier-4/emission/telemetry wrapping, event emission onto the eventual handle, the second park implementation, abort wiring and status transitions, about 250–350 lines; `app/src/harness.ts` gets a second reconcile entry for a crash mid-dispatch, about 40 lines; the timeline fold is as in A. `loop-executor` is unchanged apart from the park. New session suites are needed for the out-of-loop path; the existing loop suites do not change; the busy-rule suites grow cases for a send and an eviction during B's dispatch.

### 4.8 Fit with the target (point 8)

**Judgement (high):** B adds what the target removes. It adds a second dispatch path outside the step machine and a second park implementation, and it keeps the finished calls off the plane developers hook into. The target names tool dispatch, confirmation, elicitation and tasks as "plugins over the same step and wait primitives" and lists "four answer paths" among the things that go (`from-the-log-up.md` §5, "What goes"). B's code is deleted when the tick becomes steps.

## 5. Option C: the tick as memoized steps

The loop re-runs tick N with no mode. Each step checks a memo keyed by `(executionId, tickIndex)` and skips when it is done:

- The model step: done when tick N's assistant entry exists. The timeline is the memo, which 117 already assumes ("the model turn is on the timeline before the execution parks, so nothing is re-called", 117 §Context). On a hit the step yields the recorded output and contributes no usage. The journal's `model:generate_stream` memo stays a second, in-process memo.
- The apply-assistant step: done when that entry exists.
- Each call: done when a tool entry for its `toolCallId` exists. Otherwise it dispatches, and a parked dispatch leaves it open.
- Render, model resolution, `compileForTick`, terminal-call detection and the decide always run. The kernel accepted render-on-memo-hit as its one special case (`tools/kernel/VERDICT.md:170-171`).

`resumeExecution` seeds `N-1` when the cursor shows open calls at N, and `N` otherwise. The loop reads the memo through a session-supplied resolver, as it already reads `resolveRenderContext`.

### 5.1 Points 1–6

C shares A's placement, so A's findings for points 1–6 (§3.1–§3.6) hold as written, with three differences:

- **One path for fresh and re-driven ticks** (fact of the design, judgement high on its value). A fresh tick finds no memo and runs everything, so the memo checks are exercised on every tick, not only on resume. A mode branch runs only on resume, the least-tested path in the framework: one in-process re-drive test exists, and it seeds the crash state by hand (`app/src/__tests__/execution-resume.spec.tsx:118-180`).
- **The crash re-drive is the same code** (judgement, high). A crash during the finish, or any crash after tick N's assistant entry is durable, re-enters N, and the memo plus the orphan rule (§3.3) decides each call. C makes no special case for "continuation".
- **Fiber-local state rebuilds itself** (judgement, high). The structured-output capture, `advertisedTools` and the tick's model stamp are recomputed from the memoized output by the code that computed them the first time.

### 5.2 Blast radius (point 7)

About A's size, with the code spread across the steps instead of in one branch (judgement, moderate): `loop-executor` about 120–180 lines, `spec` about 40 (a memo resolver instead of a continuation flag), `session` about 50, `timeline` about 40. Same test surface as A. A memo-hit case also goes into the loop conformance suite, and since a fresh tick exercises the same code, the existing characterization suite covers the no-hit arm unchanged.

An optional extension, C′: move `applyExecutorResult` to right after the model step, the kernel's order (`tools/kernel/loop/drive.ts:327-348`). A crash mid-dispatch would then also re-enter tick N instead of calling the model again. **Judgement (moderate): not now.** The timeline is write-behind by default and is flushed at settle (`session/src/harness.ts:4036`), so a crash mid-dispatch usually loses that entry anyway. Writing it earlier also puts a dangling `tool_use` on the timeline for the whole dispatch window, which any render in that window (`reflect`, a forked child, a compaction outside an execution) would project. `execution-model.md` §6.2 calls this the better long-term shape at moderate confidence; it belongs with step 3 of the foundations map (timeline over the ledger), not with parking.

### 5.3 Fit with the target (point 8)

**Judgement (high):** C is the target's shape at today's scale. "The memo is the stream. Re-driving after a crash, answering a parked ask and waking from a sleep are one operation: run again, and every completed step returns its recorded result" (`from-the-log-up.md` §3). In C the memo checks are the step boundaries. Moving to the execution stream changes what backs the checks (timeline and in-memory journal now, `journal-ledger` or the execution stream later), not where they are called. The step ids line up with the target's: `assistant:<exec>:<tick>` is the assistant entry of `(exec, N)`, and `tool_result:<exec>:<tick>:<callId>` is the tool entry for `callId`.

## 6. Comparison

| point             | A, mode in the loop                                                                                            | B, outside the loop                                                                             | C, memoized steps                                                 |
| ----------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1 tick steps      | model and apply skipped by a branch; render and decide run; capture rebuilt only if the branch keeps that code | tick N's render, decide and capture never run again                                             | same as A, with no branch: every step checks its memo             |
| 2 hooks, policies | all tiers incl. `<ToolGate>`, lifecycle, telemetry; tick-start twice for N                                     | tiers 2/3 only unless the session rebuilds tier 4; no handle events; no gates or decide for N   | as A                                                              |
| 3 re-drive, memo  | needs unsealed park at 3 levels + open-call cursor; crash path reusable                                        | needs unsealed park at 2 levels + open-call cursor; second recovery path for a crash mid-finish | as A; the crash path is the same code by construction             |
| 4 busy, status    | reservation before dispatch; steer and queue unchanged; abort works                                            | no reservation unless the preamble moves out of `runExecutionCore`; race with send and eviction | as A                                                              |
| 5 tracing         | one execution, two attempt spans, finished calls under tick N                                                  | finished calls outside tick N and outside any execution span                                    | as A                                                              |
| 6 multi, re-park  | one park implementation                                                                                        | a second park implementation in the session                                                     | as A                                                              |
| 7 blast radius    | loop ~150, spec ~40, session ~50, timeline ~40; `defineLoop` must honour it                                    | session ~300, app ~40, timeline ~40; loop untouched                                             | as A, spread over the steps                                       |
| 8 target fit      | a mode to delete later, unless written as C                                                                    | adds what the target deletes                                                                    | the target's shape; the backing changes later, not the call sites |

All three options also pay for §2.5: an unsealed park in the runtime, park arms in the loop, the lifecycle projection and the session settle, evictability while parked, durable send directives, usage folded from the timeline, and the rehydrate rule.

## 7. Recommendation

**Option C: finish the parked tick in the loop by re-running it, with every step checking its memo, not with a continuation mode.** Confidence: moderate-high.

Reasons, strongest first:

1. **The finished calls go through the plane developers hook into.** A re-dispatch inside `loop.fx.runExecution` gets all three interceptor tiers, including `<ToolGate>`, `useGuardToolDispatch`, the lifecycle projection and telemetry enrichment. It gets the handle's dispatch events, and tick N's `TickResult` reaches gates, tree tick-end effects, compaction and the steer drain. B loses tier 4 and the decide unless it copies them, and a copy is a second place every future seam must be added. High.
2. **One recovery path.** Re-entering tick N is how an answer finishes a parked tick and how a crash during that finish recovers, and it is the same code a fresh tick runs. The reservation, busy rules, abort and eviction guard come from `runExecutionCore` unchanged. B needs a second reconcile entry and either a moved preamble or a race. High.
3. **It is the target's step machine at today's scale.** The memo checks sit where the target's step ids sit; replacing the timeline and in-memory journal with the execution stream changes what backs the checks, not the loop. Moderate-high.

**The biggest risk:** re-running tick N re-runs everything in it that is not a step. Render runs again, `onBeforeLoopTick` (the tree's `useOnTickStart`) fires a second time for one `tickId`, model resolution and `compileForTick` run against a tree that may have moved on (a dropped tool fails `ToolNotFoundError`), and a memo hit that is folded into usage double-counts. Each needs a deliberate rule, and the tests have to pin them. Next to it is the runtime change every option needs: an op exit that records `parked` without a terminal. It touches the operation runner every harness uses, and the journal conformance suites have to pin that a parked op neither replays nor reads as orphaned.

**What would change my mind:**

- If the production loop is about to be replaced by the kernel's `drive()` (`tools/kernel/VERDICT.md:255-263`, strangler step 2), the memo checks should be written once there. Production would then get the smallest form of A, sized as throwaway.
- If Ryan wants tick-start hooks to fire exactly once per `tickId` and no render for a parked tick, a narrow A that skips render and `onBeforeLoopTick` fits better than C. It costs the rebind of state-dependent tree tools.
- If adopters rely on custom loops through `defineLoop` for parking, B's "the loop only needs `startTickIndex`" is a real advantage. I found no such adopter in this repo; Knowify uses the default loop as far as I know, which I did not verify here.

## 8. Open questions for Ryan

1. **Unsealed park or attempt-qualified op ids?** A park can end `tool:dispatch`, `loop:tick` and `loop:execution` without a terminal (a recorded `parked` marker), or the re-drive can run under `…:<attempt>` op ids. I recommend the unsealed park: it is the kernel's `parked` step status and keeps one op per step.
2. **Hooks across attempts.** Should `onBeforeLoopTick` / `useOnTickStart` and `onBeforeLoopRunExecution` / `useOnExecutionStart` fire again on a re-drive, with an `attempt` (or `continued`) field on `TickInput` and `RunExecutionInput` so a hook can tell? And should `onAfterLoopRunExecution` fire at a park, or only at the real end?
3. **The model step's memo.** Is the timeline's assistant entry the memo for a parked tick (117's premise), with the journal as a second, in-process memo? That gives the loop a read port into the timeline, which it does not have today.
4. **Guards on the re-run.** A guard is re-evaluated when the parked call runs again, so it can veto a call the user has just answered. Is that the intended policy, or should a call admitted once stay admitted?
5. **Tool-set drift.** If the re-render no longer declares the parked call's tool, should the call fail `ToolNotFoundError` (the kernel's pinned limit) or dispatch against the declaration recorded at park?
6. **Send directives on resume.** Should `tools`, `allowedTools`, `maxTicks`, `timeoutMs`, `toolConcurrency`, `responseFormat`, `connectionId` and `clientId` be persisted with the execution so a re-drive keeps them? The live `output` schema cannot be persisted. Do structured-output sends simply not park?
7. **Usage across attempts.** Should the boundary's usage be folded from the timeline (the kernel's `endTurn`) instead of the in-memory rollup, so an evicted and resumed turn reports what it cost?
8. **C′, the early assistant apply.** Move `applyExecutorResult` ahead of dispatch now, or with the timeline-over-ledger step? I recommend later.

## What I could not determine from the code

- Whether any adopter runs a custom loop through `defineLoop` or `createApp({ loop })`.
- How every provider projection handles a tick's tool results that land as two groups (siblings at park, the rest later) with nothing between them. The renderer drops non-`message` entries (117 §Mechanism 1); I did not trace each adapter's grouping of consecutive `tool` entries.
- How `findOrphaned` consumers, if any outside the tests, would treat an op with `requested` and no terminal. I found no production caller in the files read.
