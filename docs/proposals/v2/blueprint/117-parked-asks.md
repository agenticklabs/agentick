# 117 — An ask outlives its fiber: parked tool calls

Status: PROPOSED · 2026-12-12 · Step 1 of `foundations-map.md` ("waits are records, not fibers").

## Context

On 2026-12-12 on Knowify staging, `ask_user` raised a form at 17:04, waited out the elicitation default (`DEFAULT_TIMEOUT_MS`, 5 minutes, `elicitation/src/harness.ts`), and resolved `failed{timeout}`. The model wrote the question again as text and the turn ended. The session went idle and was evicted at 17:12. At 17:20 the user answered the form, which the panel still showed: `session/respond_to_elicitation` threw `SessionNotFoundError`, because the answer path finds sessions in memory only, and the client's elicitations handle never drops an ask the server stopped waiting for.

The timeout guards memory. Because the question exists only as a fiber awaiting a `Deferred`, ending the wait ends the question.

### What decided the shape

- `docs/site/specs/waiting-requests.md` (2026-10-01) asked whether "an elicitation survives a server restart and is answered afterwards" is a product requirement (§7 question 1), and whether a session that rehydrates as `input_required` is interrupted or re-driven (question 2). Ryan, 2026-12-12: yes, it survives and is answered afterwards. An answer continues the execution. A new user message supersedes an open ask: the agent treats it as ignored, or answered by other means.
- `docs/site/specs/asks-and-dispatch.md` (2026-10-03) designed keyed asks: every ask gets a key, the memo is checked first, and the host's strategy (park, unwind, promote) is a property of the crossing, not of the asker (§6, §7). Its question 3, "answer after the fiber is gone: the answer writes the memo and a re-drive picks it up", is the one answered yes above. Its §5.3 lists the failing cases this blueprint has to handle.
- The kernel (`tools/kernel/loop/asks.ts`, `loop/step.ts`, `specs/Step.tla`) built and model-checked the model: positional ask ids `ask:<tick>:<callId>[:n]`, a memo consulted first, an ask raised as a record before anyone waits, a linger during which the drive waits live, then `Parked` thrown so the handler unwinds and the execution ends `input_required`, the first answer wins (`AskClosed` for later ones), and the step is re-run with the answer memoized. This blueprint ports that model into the production loop.
- ADR 109 (memoize-and-re-drive) and `execution-resume.md` (`resumeExecution`, `startTickIndex`) are the re-drive this uses. Parking does not need a durable operation journal: the model turn is on the timeline before the execution parks (below), so nothing is re-called.

## Decision

An ask that outlasts its linger **parks** if the tool that raised it can be re-run. The ask is a record on the session's timeline. The handler unwinds with a typed signal, and the execution ends in `input_required` holding no fiber, so the session can passivate. An answer, arriving at any time on any activation of the session, is committed to the record (first answer wins), and the execution is re-driven from the parked tick. The re-run handler's ask returns the committed answer. A new message to the session supersedes every open ask: each waiting call gets a synthetic result saying the user moved on, and the message proceeds.

An ask from a tool that cannot be re-run keeps today's behaviour: it waits out its timeout, live.

## Vocabulary

| term       | meaning                                                                                                                                                                                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ask        | One question to an outside party, raised by a tool call. v1 covers `ctx.elicit`; tool confirmation and client-run tools are the same shape (`asks-and-dispatch.md` §6) and follow.                                                                                                      |
| key        | `ask:<tickIndex>:<toolCallId>:<n>`, with `n` the ordinal of the ask within the call. A handler may pass its own key. A fingerprint (hash of message and schema) travels with it. A re-run that asks something different under the same key supersedes the old ask and raises a new one. |
| linger     | How long the drive waits live before parking. Per kind, overridable per ask.                                                                                                                                                                                                            |
| park       | The handler unwinds, the tick ends without the parked calls' results, and the execution ends `input_required`.                                                                                                                                                                          |
| resolution | `answered` (accept or decline, as today's outcomes), `superseded` (a new message), `cancelled` (the user dismissed it, or the session ended). `expired` is reserved for deadlines, which v1 does not enforce.                                                                           |

## Mechanism

1. **The record.** Raising an ask appends a timeline entry before the request is published: `{ kind: "ask", ask: { key, fingerprint, executionId, tickIndex, toolCallId, correlationId, request, raisedAt } }`. Its resolution appends `{ kind: "ask-resolved", key, resolution, value?, at }`. Timeline stores are kind-agnostic (`timeline-postgres` stores opaque `jsonb`), and the renderer keeps only `message` entries (`timeline/src/placement.ts`), so neither reaches the model. Pending asks are a fold: asks without a resolution. The `correlationId` is derived from the key, so a live answer and a parked answer address the same ask.
2. **Memo first.** `ctx.elicit` derives the key and reads the fold. An answered key returns its value without asking.
3. **Live wait.** Unanswered, the ask is raised and the drive waits up to its linger exactly as today: same channel, same snapshot, same `input_required` fold. An answer in time resolves the fiber and appends the resolution.
4. **Park.** When the linger ends:
   - If the tool is re-run safe (`readOnlyHint` or `idempotentHint`), `ctx.elicit` fails with `AskParked`, a typed signal on the failure channel in the pattern of `OperationVeto` / `OperationDefer` (`runtime/src/substrate/op-signals.ts`). It is not a terminal, because a terminal is memoized by op id. The tool executor reports the dispatch as parked rather than turning it into an error result.
   - Otherwise the ask keeps waiting until its timeout, as today.
5. **The parked tick.** The loop already awaits every call of a tick (`loop-executor/src/harness.ts`, `Effect.all` in `tickBody`). If any call parked, it applies the assistant message and the finished calls' results through the existing applicators, writes no result for the parked calls, and ends the run with stop cause `parked`. It writes no turn boundary, because the execution has not ended. The session status `input_required` is persisted with the execution id and actor, the reservation is released, and the session is evictable. The execution handle's result resolves `{ outcome: "parked", asks }`.
6. **Answer.** `session/respond_to_elicitation` activates the session (`openSession` without `create`) instead of throwing when it is not live.
   - If a live fiber is waiting on the correlation id, it resolves as today.
   - Otherwise the session finds the pending ask in the fold and commits the resolution. A second answer to a resolved ask is refused with `AskClosed`, not silently dropped.
   - When the execution has no pending asks left, it is re-driven: `resumeExecution(executionId)` starts the loop at the parked tick in continuation mode. The tick's assistant message is already on the timeline, so the model is not called; the calls without results are dispatched again under their original `toolCallId` and `tickId`. Their asks return the committed answers, their results are applied, and the loop goes on to the next tick. A re-run that raises a new ask parks again.
7. **Supersede.** A `send` to a session with open asks resolves each of them `superseded` before its normal busy rules apply.
   - A parked call gets a synthetic, provider-shaped result: "The user did not answer this question; they sent a new message instead." The parked execution ends with a boundary (outcome `succeeded`, stop cause `halted`, reason `superseded`), and the send starts a new execution.
   - A lingering ask is aborted with the same reason, its call gets the same synthetic result, and the tick completes. The message steers as today, draining at the next tick. This extends what `steer()` already does for `declineOnSteer` confirmations (`tool-executor/src/harness.ts`, `parkForSteer`).
8. **Withdrawal.** Every resolution publishes on the elicitation channel `{ requestType: "resolved", correlationId, resolution }`. So does a non-parkable ask that times out. The client's elicitations handle drops the ask on it. Today it drops an ask only when it answers it itself or a snapshot arrives.
9. **Snapshot.** The elicitation channel snapshot is the live registry's pending requests plus the pending asks in the fold, so a panel opened on a parked session shows its asks. `sub/subscribe` with a `session` or `session-tree` scope activates the session (the rest of foundations step 2 follows separately).
10. **Rehydrate.** A session whose adopted record is `input_required` and whose fold has pending asks is parked: it stays `input_required`, and nothing is re-driven until an answer or a send. An adopted `input_required` with no pending asks is an interrupted execution and closes as `reconcileInterruption` closes one today. Today both are orphaned.

## What v1 does not do

- Deadlines. The ask records `deadline` if given, but nothing enforces it: no durable scheduler exists in agentick (`kernel-on-ledger.md` leaves the job store open). Knowify could later declare through `automations-api`.
- Confirmation and client-run tools. Same record, same strategy; they move once elicit is proven.
- The MCP 2026 unwind (`waiting-requests.md` Option C) and promotion to a task (Option B). The key and the fold are what both need, so v1 does not block them.
- Code mode. Blueprint 116 (suspendable code execution, branch `feat/code-psychoscript`) gives `@agentick/code` a `suspended` outcome with engine-owned state and the binding calls it waits on. A parked `execute_code` call is the second user of this blueprint: its ask's record also carries that state, and its re-run resumes the program instead of re-running it. That is a follow-up once both land.
- Cross-replica answers. Activation is per process until foundations step 4.
- The durable pending-request layer (`RequestResponder`'s durable half, `PendingRequestStore`). This design does not use it. `waiting-requests.md` recommends deleting it (Option A); that is a separate change.

## Tests

- **Live path unchanged:** an answer within the linger resolves exactly as today, with a resolution entry appended.
- **Park, evict, answer:** a re-run-safe tool asks; the linger passes; the execution ends `{ outcome: "parked" }` with no boundary and the session evictable; the session is evicted; the answer arrives through the wire on a fresh activation; the execution resumes under its original id; the model's next input holds the tool result with the answer; the turn ends with one boundary.
- **Across a restart:** the same with a second app over the same stores.
- **First answer wins:** the second answer to one ask is refused with `AskClosed`.
- **Two parallel asks:** the execution resumes only when both are answered.
- **Re-run asks again:** the first ask's memo returns; the second parks.
- **Changed question:** a re-run whose ask fingerprint differs supersedes the old record.
- **Supersede, parked:** a send to a parked session gives the parked call a synthetic result, a boundary, and a new execution for the message.
- **Supersede, lingering:** a send during the linger aborts the ask, completes the tick, and the steer drains at the next tick.
- **Not re-run safe:** a tool without the hints waits out its timeout and parks nothing.
- **Withdrawal:** the client handle drops an ask on its resolution frame, from all three resolutions.
- **Snapshot:** a subscription to a parked session's elicitation channel opens with its pending asks.
- **Rehydrate:** `input_required` with pending asks stays parked; without them it is closed as interrupted.

## Adoption in Knowify

- `ask_user` declares `readOnlyHint: true`, and stops catching the park signal: it rethrows when `isAskParked(error)`.
- The v3 panel drops an ask on its resolution frame. Its task views attach after activation instead of failing on a hibernated session.

## Decisions

Taken (Ryan, 2026-12-12):

1. **Asks live on the timeline,** so the agent always knows about them. That needs more than storage: the renderer keeps only `message` entries, so open asks reach the model through a projection (a default `<OpenAsks>` section in the timeline's place, replaceable like every other section), and a resolved ask is visible through its call's result.
2. **The linger stays long by default:** today's 5 minutes for an elicit, configurable per app, per kind and per ask. Parking means a long linger no longer costs the question, only memory.
3. **Re-run safety is inferred from the MCP hints** (`readOnlyHint || idempotentHint`), **and a developer can state it explicitly** on the tool, which overrides the inference either way.
4. **The key form:** ordinal plus fingerprint, with an optional explicit key.

Open:

5. **Where a parked tick is finished.** Continuation mode in the loop (dispatch a tick's unfinished calls without calling the model), or completing the parked calls outside the loop and re-driving from the next tick. The impact reaches across the framework (the tick's structure, its hooks and tracing, ADR 53's busy rules, the crash re-drive), so it gets its own investigation before either is built.
