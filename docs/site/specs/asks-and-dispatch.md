# Asks and dispatch — the current machinery, and the keyed-ask design against it

Status: research, 2026-10-03. Not committed. Nothing here is built or changed. Working tree of
`feat/crossings` read as-is. Builds on `waiting-requests.md` (the live registry, the unused
durable layer, the "four copies" finding) and `mcp-latest.md` (MRTR, Tasks, Direction C). Those
are not repeated; where this document relies on them it says so. Paths are relative to
`packages/` unless they start with `docs/`.

## 1. The question

Ryan is weighing a design where every "ask for input" — tool confirmation, elicitation, gates,
task input, client-run tools — is **keyed data**:

- a tool's ask has a stable key;
- `ctx.elicit` returns the recorded answer if one exists for that key;
- if none exists, the **host** decides: wait in place (in-process; the fiber parks), or end the
  request and re-run the handler when the answer arrives (MCP 2026 MRTR; durable).

To judge it, this document lays out exactly how asking and admission work today, ask kind by ask
kind, and then tests the design against each one.

Short answer, up front (details in §5–§6):

- **Four of the five ask kinds are already one mechanism.** Tool confirmation, `ctx.elicit`,
  sandbox permission and task input all end in `ElicitationHarness.elicit` with a `hints.kind`
  tag. Client-run tools use the same registry/snapshot/inbox machinery on a second channel.
  **Gates are not asks** — nothing external is waited on; the model is the obligated party and
  the "answer" is a knob write. (High confidence.)
- **The runtime already has the memo the design needs**: `runOperation` replays a completed
  operation by `opId` from the journal (`runtime/src/substrate/operation-runner.ts:367-372`).
  `tool:confirm` and `tool:client-call` already key their op by `toolCallId`; `elicitation:elicit`
  does not (fresh ULID per call). The keyed-ask design is, in-process, mostly "give the elicit op a
  stable id". (High confidence on the mechanism; moderate on sufficiency, see §5.3.)
- **Over MCP 2026 the journal memo does not help**: a retry is a new request with a new
  `toolCallId`, so the memo must ride `requestState`. The key must therefore be scoped to "this
  handler run", with the host supplying the outer scope. (High confidence.)
- There are **two confirmation mechanisms** (`tool:confirm` and `<ToolGate>`), a guard `defer`
  verdict with **no consumer** for tool calls, and a `ctx.elicit` that **does not receive the
  dispatch's abort signal**. These are found defects, independent of the design.

---

## 2. Dispatch path and admission points

### 2.1 The path, in order

A model tool call: the loop calls `toolExecutor.fx.dispatch` with `via: "model"`
(`loop-executor/src/harness.ts:1541-1565`). That is the declared command `tool:dispatch`, opId
`i.opId ?? tool:dispatch:${toolCallId}` (`tool-executor/src/harness.ts:264-279`). Every check the
call passes, in execution order:

| #   | Checkpoint                                                                      | Where                                                                                                                                                                    | Who registers / decides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | What it can do                                                                                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | **Model visibility** — which tools the model is offered                         | `compileForTick({ exposure: "model" })` then `allowedTools` filter (`loop-executor/src/harness.ts:1175-1194`); tree `<Tool>` mounts via `replaceCompilerTools` (`:1107`) | Declaration `exposure`; per-send `allowedTools`; what the tree renders                                                                                                                                                                                                                                                                                                                                                                                                                                    | Hide. **Not enforced at dispatch** (see 2.3)                                                                                                                                                                                                      |
| 1   | **Journal replay**                                                              | `lookupTerminal(opId)` → replay (`operation-runner.ts:367-372`)                                                                                                          | Runtime                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Return the cached terminal of a completed call with the same opId; nothing below runs                                                                                                                                                             |
| 2   | **Interceptor chain on `tool:dispatch`**                                        | `operation-runner.ts:389-406`: tier-4 call-scoped middleware first, then tier 2/3 (own + inherited), stable-sorted guards outermost                                      | Tier 4 per send (`session/src/harness.ts:3741-3764`): lifecycle-projection tool hooks tagged as guards (`session/src/lifecycle-projection.ts:331-336`), model facade, **tree interceptor forwarder** (`<ToolGate>`, `useGuardToolDispatch`; `session/src/harness.ts:4547-4562`, `compiler/src/tree-interceptors.ts:70-101`), telemetry. Tier 2/3: `app.use/guard/hook`, `session.use/guard/hook`, `createApp({ guards, hooks })`, inherited LIVE via `interceptorParent` (`app/src/harness.ts:3068-3075`) | Guard: proceed / veto / defer / replace (`spec/src/data/outcomes.ts:36-45`, `runtime/src/substrate/op-signals.ts:30-56`). Transform (`.use`, `onBeforeToolDispatch`): rewrite input/output. **Sees the raw, unvalidated input**                   |
| 3   | **Registry lookup**                                                             | `tool-executor/src/harness.ts:833-838`                                                                                                                                   | Registry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Hard fail `ToolNotFoundError`                                                                                                                                                                                                                     |
| 4   | **Exposure vs door**                                                            | `:839-847`                                                                                                                                                               | Declaration `exposure: ("model"\|"dispatch"\|"runtime")[]` (`spec/src/data/declarations.ts:34`)                                                                                                                                                                                                                                                                                                                                                                                                           | Hard fail `ToolPermissionError`                                                                                                                                                                                                                   |
| 5   | **Task-mode pre-flight**                                                        | `:863-884`                                                                                                                                                               | `taskSupport` × caller `task`                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Hard fail `ToolTaskModeConflictError`                                                                                                                                                                                                             |
| 6   | **Handler resolution**                                                          | `:894-909`                                                                                                                                                               | `handlerRef` absent ⇒ client-handled                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Hard fail `ToolHandlerMissing`                                                                                                                                                                                                                    |
| 7   | **Narration strip + input validation**                                          | `:920-953`                                                                                                                                                               | Declaration schema                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Hard fail `ToolValidationError`                                                                                                                                                                                                                   |
| 8   | **`dispatchPolicy`** (admission)                                                | `:1132-1160`; default `speakOnlyForNonOwners` (`dispatch-policy.ts:11-17`)                                                                                               | `createApp({ toolExecutor: { dispatchPolicy } })` (`app/src/harness.ts:327-330`, `tool-executor/src/types.ts:97-104`)                                                                                                                                                                                                                                                                                                                                                                                     | Proceed or veto only (`spec/src/data/declarations.ts:137-160`). Veto = soft `DispatchResult` (`isError`, `executedBy: "agentick"`)                                                                                                                |
| 9   | **`tool:confirm`** (ask or not)                                                 | Projection `askFromAnnotations` (`confirm.ts:62-75`), message/preview resolution (`harness.ts:1180-1194`), nested command `:1195-1212`, body `confirmBody` `:740-822`    | The tool's `requiresConfirmation` (boolean or predicate) or hints (`readOnlyHint` never asks, `destructiveHint` asks; `confirm.ts:77-80`); then guards/hooks on `tool:confirm` (`guards.toolConfirm`, `onBeforeToolConfirm` / `onAfterToolConfirm`)                                                                                                                                                                                                                                                       | Approve (optionally `modifiedArguments`), deny, aborted → soft denial result (`:1214-1239`); timeout → hard `ToolConfirmationTimeoutError` (`:792-800`). A guard on it can veto or replace with a resolution without asking (`confirm.ts:97-108`) |
| 10  | **Re-validate edited arguments**                                                | `:1244-1258`                                                                                                                                                             | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Hard fail `ToolValidationError`                                                                                                                                                                                                                   |
| 11  | **Execute**: client relay (`:1305-1430`) or handler with timeout (`:1432-1604`) | —                                                                                                                                                                        | Inside the handler: `ctx.elicit`, sandbox permission, `ctx.tasks` asks (§3)                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 12  | **Output validation**                                                           | `:1620-1639`                                                                                                                                                             | `outputSchema`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Hard fail `ToolValidationError`                                                                                                                                                                                                                   |

The lead's "five admission points" are rows 0, 2, 4, 8 and 9. Counting every place a call can be
refused before its handler runs, there are nine (rows 1–10 minus the pure lookups); five of them
are **policy seams** an adopter can program: visibility (0), interceptors (2), exposure (4),
`dispatchPolicy` (8), `tool:confirm` and its hooks (9).

### 2.2 How a refusal reaches the model

- Rows 3–7, 10, 12: the dispatch rejects; the loop catches it and writes a `tool_result` whose text
  is `reasonOf(err)` (`loop-executor/src/harness.ts:1599-1640`, `:1862-1868`).
- Row 2 veto: terminal `vetoed`, `OperationOutcomeError`; the loop renders it as
  `Tool "x" not permitted: <reason>` (`:1862-1867`). A host-door caller (`session.tools.dispatch`)
  gets a **rejection**.
- Row 8 veto: a **resolved** `DispatchResult` with the same text shape (`harness.ts:1143-1159`).
  Host-door callers get a result, not a rejection.
- Row 9 denial: resolved, `Tool "x" denied: <reason>` (`:1217-1238`).
- Row 2 **defer**: terminal `deferred` (`operation-runner.ts:596-607`). Nothing consumes it: the
  only reads of `retryAfter` are the signal class, the terminal mapping and the memory journal
  (`op-signals.ts:41`, `operation-runner.ts:607,637`, `memory-journal.ts:567`). The loop treats it
  as a failed dispatch with `reasonOf` text. **For tools, `defer` is a failure with a misleading
  name.** (High confidence; pinned only as "ends the call `deferred`" in
  `session/src/__tests__/tree-interceptors.spec.tsx:533-545`.)

### 2.3 Redundancies, and why each exists

1. **`dispatchPolicy` (8) vs a guard on `tool:dispatch` (2).** Both decide "may this actor call
   this tool". A guard can already read `actor` and `principal` (they are on `EventScope`, hence
   on the guard's `RuntimeContext`; `spec/src/data/events.ts:111-119`). What `dispatchPolicy` adds
   is position: it runs **after** validation (sees typed input) with the full handler ctx, and its
   veto is a **soft result** for every door, including the host door. Verdict: it is a guard
   placed at the right point in the pipeline because the interceptor chain on `tool:dispatch` runs
   at the wrong point (before validation). The duplication is real and would disappear if
   admission were a guard on a post-validation command (the same shape `tool:confirm` already
   is). Moderate confidence that folding it in loses nothing.
2. **`<ToolGate>` (a tree guard on 2) vs `tool:confirm` (9).** Two confirmation mechanisms.
   `<ToolGate>` (`compiler-react/src/react/components/tool-gate.tsx:53-59`) awaits an adopter
   `confirm(input)` — typically `elicitation.elicit` — inside the `tool:dispatch` guard. Compared
   with `tool:confirm` it: runs **before** exposure and validation, so it can ask a human about a
   call that then fails validation; sends no `hints.kind: "tool_confirmation"` or
   `toolUseId`/`arguments` metadata, so the client's `toolConfirmation()` parser does not recognise
   it (`tool-executor/src/client/confirm.ts:119-124`); supports no `modifiedArguments`, no steer
   decline, no `confirmation` record on the result. The tree forwarder is generic over command
   tags (`collectTreeInterceptors({ mountId, command })`, `session/src/harness.ts:4556`), and
   `tool:confirm` runs nested in the dispatch fiber, so a tree hook on `tool:confirm` is the
   capability `<ToolGate>` was written to demonstrate. Verdict: **redundant; delete or rewrite
   over `tool:confirm`.** High confidence on the redundancy; moderate that the tree forwarder
   reaches the nested command without change (not tested).
3. **Visibility (0) vs exposure (4).** Different jobs, not redundant: exposure is "which door may
   call", visibility is "what the model is shown". But `allowedTools` is enforced only at listing
   (`loop-executor/src/harness.ts:1185-1194`, comment: "this scopes the model's view, not the
   registry"); `dispatchBody` checks exposure only. A model that names a hidden but model-exposed
   tool will have it dispatched. Moderate-high confidence (code reading; no test either way).
4. **Guard `replace` on `tool:dispatch` vs a hook on `tool:confirm` answering without asking.**
   Both short-circuit; different questions (skip the tool vs skip the ask). Not redundant.

**Doc drift found:** the tool-executor README documents a `tools.guardDispatch(...)` method
(`tool-executor/README.md:509,521`) that does not exist in code (only `base-harness.ts:944`
mentions it in a comment); and `harness.ts:283` names an `onToolConfirm` hook while the derived
names are `onBeforeToolConfirm` / `onAfterToolConfirm` (`spec/src/hooks/derivation.ts:133-144,
295-298`).

---

## 3. Each ask kind

### 3.1 Tool confirmation — `tool:confirm`

- **Asked:** by the dispatch body, only when `ask` is true after hooks
  (`tool-executor/src/harness.ts:745-747`). The body calls `this.elicitation.elicit` with
  `TOOL_CONFIRMATION_REPLY_SCHEMA`, `hints.kind: "tool_confirmation"` and metadata
  `{ toolUseId, toolName, arguments, preview? }` (`:755-778`). Reply schema: `approved` (required),
  `always`, `modifiedArguments`, `reason` (`confirmation-schema.ts:31-99`). That schema is **not
  MCP-flat** (`modifiedArguments: { type: "object" }`), so it cannot be sent as an MCP elicitation
  verbatim.
- **Where it waits:** in the elicitation harness's registry, inside the `elicitation:elicit` op,
  inside the `tool:confirm` op, inside the `tool:dispatch` op — one fiber, parked
  (`:779-781`).
- **Cancellation:** the dispatch's controller signal, combined with a steer controller when
  `declineOnSteer` (`:749-776`, `:824-829`); `steer()` aborts every parked confirmation of the
  execution (`:458-463`), which resolves as a denial "superseded by a new message"
  (`:783-790`, `confirm.ts:95`).
- **Timeout:** `annotations.confirmationTimeoutMs ?? input.confirmationTimeoutMs ??
defaultConfirmationTimeoutMs` (`:1191-1194`), else the elicitation default of 5 minutes
  (`elicitation/src/harness.ts:108`). Timeout is the one **hard** outcome (`:792-800`).
- **Answer delivery:** a client answers the elicitation (§3.7). In-process, a hook answers by
  replacing the command result.
- **What is recorded:** the `tool:confirm` op's journal envelopes (input = `ToolConfirmInput`,
  terminal = `ToolConfirmationResolution`), and the inner `elicitation:elicit` op's envelopes.
  The resolution rides `DispatchResult.confirmation` (`spec/src/protocol/tool-executor.ts:239-249`).
  **Nothing about the confirmation reaches the timeline** except the denial text in the
  `tool_result` (no `confirmation` reads in `session/src/harness.ts`, `loop-executor`, `timeline`).
- **`always`:** relayed and forgotten. Remembering a grant is application policy: write it from
  `DispatchResult.confirmation`, read it back in a `tool:confirm` hook
  (`spec/src/protocol/tool-executor.ts:672-677`). Only the tool-executor reads `always`
  (`harness.ts:819`).
- **Already keyed:** opId `tool:confirm:${toolCallId}` (`harness.ts:286-293`), so a re-dispatch of
  the same call replays the decision from the journal.

### 3.2 `ctx.elicit` in a tool handler

- **Built:** per dispatch as `buildSessionElicit({ harness, runtime: capturedRuntime })`
  (`tool-executor/src/harness.ts:1080`), which runs `harness.elicitFx(request, opts)` on the
  dispatch's captured runtime so the op inherits `executionId` / `tickId`
  (`elicitation/src/elicit-sugar.ts:294-308`, `harness.ts:269-291`). The raw harness is also on
  `ctx.elicitation` (`tool-executor/src/harness.ts:1070`).
- **Path:** `elicit()` → `elicitation:elicit` op, opId `elicitation:elicit:${generateId()}`
  (`elicitation/src/harness.ts:273-279`) → `elicitForm` / `elicitUrl` → `BaseHarness.request(
ELICITATION_CHANNEL, payload, { timeoutMs, signal?, scope })` (`:343-350`, `:396-399`) → publish
  `session:channel:elicitation` with `requestType: "request"`, `correlationId`, `replyTo`
  (`runtime/src/substrate/base-harness.ts:2256-2300`) → client answers → inbox
  `request-response` → `requests.resolve` (`base-harness.ts:2201-2213`) → server-side
  re-validation against the live Standard Schema (`elicitation/src/harness.ts:572-594`).
- **Never rejects:** every terminal is an `ElicitationResult` (`accepted` / `declined` /
  `cancelled` / `failed{timeout|aborted|schema_violation}`; `:623-637`). The sugar throws
  `ElicitationDeclined` / `ElicitationCancelled`; `try*` variants return outcomes.
- **Reconnect:** `channelSnapshotPayload()` projects `pendingRequests(ELICITATION_CHANNEL)` as the
  opening frame for a new subscriber (`:487-496`). Includes confirmations and sandbox asks.
- **Close:** `teardown()` → `requests.cancelAll("harness_closed")` (`:464-466`).
- **Flat schema:** not enforced in-process (`:325-330`). `assertFlatSchema` /
  `checkFlatSchema` exist (`elicitation/src/flatness.ts`) and have **no production caller**; the
  sugar builds flat schemas by construction (`elicit-sugar.ts:52-68`).
- **Defect — no abort propagation.** The sugar never passes a signal: `runForm` and `sendUrl`
  send only `timeoutMs` (`elicit-sugar.ts:325-345`); the `Elicit` methods take no signal
  (`spec/src/protocol/elicit-api.ts:137-149`); `ElicitFn` would accept one (`:51-54`). The
  dispatch's abort fails the handler race (`tool-executor/src/harness.ts:1460-1484`) but leaves
  the ask registered — still in the snapshot, still holding the session's `input_required`
  count — until its timeout or harness close. Moderate-high confidence from code; no test covers
  abort during a handler's `ctx.elicit` (the eleven specs that use `ctx.elicit` were checked by
  name).
- **Defect — `timeoutMs: "never"` is five minutes.** `timeoutOptToMs("never")` returns
  `undefined`, so the harness default applies (`elicit-sugar.ts:257-261`).
- **Not keyed:** a fresh opId per call, so no journal replay; a re-run handler asks again.

### 3.3 Sandbox permission

- `checkPermission(kind, target)` consults a static ACL plus a **session-learned ACL**; only a
  `pending` verdict asks (`sandbox/src/harness.ts:567-574`).
- Asks through `this.elicitation.elicit` with `hints.kind: "sandbox_permission"`, structured
  metadata, a flat reply schema (`decision` enum, `pattern`, `reason`;
  `sandbox/src/permission-schema.ts:43-50`), timeout `permissionTimeoutMs` (default 30 s)
  (`harness.ts:600-610`, `:198-199`).
- On timeout it **does not fail**: it applies `permissionTimeoutDecision` (default `deny`)
  (`:612`). No signal is passed: an aborted tool call leaves the ask pending until 30 s.
- **It memoizes its own answers**: `allow-session`, `allow-session-pattern`, `deny-session` write
  the session ACL (`:615-642`); the ACL can be exported/imported (`:648-653`; "for persistence via
  StateHarness", `sandbox/src/acl.ts:87`). This is the opposite policy to `tool:confirm`'s
  `always`, which the framework forgets. Same idea (a standing grant), two answers.

### 3.4 Gates

- A gate is "a rule about loop continuation" with three species (`gates/src/descriptor.ts:1-35`):
  **latch** (armed by `activateWhen`, cleared by the model via `knob_set` or by host `clear()`),
  **verified** (code predicate every tick; knob read-only), **stop** (ends a loop that would
  continue; no knob).
- **How it blocks:** at tick end, an engaged value gate calls `loop().continueAfterTick(...)`
  when the loop would otherwise stop (`gates/src/controller.ts:596-616`); a stop gate calls
  `stopAfterTick` (`:546-551`). Nothing parks. No fiber waits. The model is shown the gate's
  instructions and must act.
- **Who answers:** the model (`knob_set` on the backing knob), the predicate (verified gates), or
  the host via `clear` / `defer` / `override`, exposed on the wire as `gates/clear`,
  `gates/defer`, `gates/override`, `gates/list` through the generic dynamic-command lane
  (`gates/src/wire-augment.ts:21-45`).
- **Relation to knobs:** a value gate registers its backing knob (`registerKnob` →
  `knobs.register`, fire-and-forget; `controller.ts:413-415`) and mirrors it through a knob
  subscription (`:390-402`). The registration is sync because `register` is called during render
  (`useGate`), which is why the resulting `knobs:command:register` op orphans (`TODO(op-scope)`,
  `:404-412`) — the slice-1 note.
- **Durable:** the gate value is a knob value (knobs store). Timeout: none of its own.
- **Judgement: a gate is not an ask.** There is no external party, no wait, no correlation, no
  answer schema. The only "ask-like" face is that a person can answer a gate from a client via
  `gates/clear`, which is an ordinary command. High confidence.

### 3.5 Task input (ADR 68 / 69 / 115)

- A task's `ctx.elicit` is `buildTaskElicit` (`tasks/src/task-elicit.ts:59-83`): guard
  `interactive ⊥ detached` (`assertInteractive`, `:46-50`: a detached task throws
  `DetachedTaskCannotElicitError` before any escalation), then
  `awaitingInput(escalate(request, opts), { message })`.
- `awaitingInput` reports `status: "input_required"` with `statusMessage = request.message`, and
  `working` when the promise settles (`tasks/src/executor.ts:67-95`). The report path persists the
  record to the `TaskStore`.
- `escalate` is a nested `inbox.ask` to `session:<sessionId>` with an `EscalationEnvelopePayload`
  `{ class: "elicit", request, lineage }`, bound `ESCALATION_TIMEOUT_MS` = 24 h, interrupted by the
  task's signal (`tasks/src/harness.ts:628-660`, `runtime/src/substrate/escalation-protocol.ts:55`).
- Each session hop: consult its escalation interceptor (a hop may answer, deny or forward;
  `session/src/harness.ts:3203-3231`), forward to the spawner, or at the root call
  `this.elicitation.elicit(request)` — **without a signal** (`:3263-3273`). The root ask is then an
  ordinary elicitation (§3.2), answered the same way.
- **Cancel gap:** the task's signal interrupts its own `inbox.ask` join, but `LocalInbox.ask` runs
  the handler as a separate root fiber (`runtime/src/substrate/local-inbox.ts:237-251`), so the
  root session's elicitation stays pending until its own 5-minute timeout. Moderate confidence
  (code reading).
- **What is durable:** the `TaskRecord` — `status: "input_required"` and `statusMessage`
  (`spec/src/protocol/tasks-store.ts:59-97`). **The ask itself is not on the record** (no request,
  no schema, no answer). After a restart, ADR 68 yields `interrupted`; nothing can re-ask.
- **ADR 115 (DRAFT):** a dispatch is promoted to a task lazily — when a caller asks for a ref, the
  handler asks for one, or "a person detached it mid-wait" (`docs/proposals/v2/blueprint/
115-tasks-as-the-background-primitive.md:16-19`). Completion wakes the session with one turn.

### 3.6 Client-run tools

- **Declared:** in the browser via the tool-executor client surface; registered server-side by
  `session/set_client_tools` as handler-less registrations (`gateway/src/wire/session-extension.ts:
405-438`). `handlerRef` absent ⇒ client-handled (`tool-executor/src/harness.ts:894`).
- **Confirmation first:** client-handled calls pass `tool:confirm` before relay (`:1168-1170`).
- **`requiresResponse: true`:** a `tool:client-call` op, opId `tool:client-call:${toolCallId}`
  (`:1316-1331`), whose body is `this.request(TOOL_CALL_CHANNEL, relay, { timeoutMs:
ann.responseTimeoutMs ?? input.responseTimeoutMs, signal: controller.signal })` (`:1332-1338`).
  Timeout → `defaultResult` if declared, else hard `ToolCallTimeoutError`; abort → hard
  `ToolAbortedError` (`:1339-1382`). **No default timeout** — with neither value set the relay
  waits on the dispatch signal only.
- **Otherwise:** fire-and-forget `notifyChannel`, resolved with `defaultResult` or a canned block
  (`:1383-1410`).
- **Addressing:** `target: input.context.clientId` unless `broadcast` (`:1327-1329`). The server
  does not check who answers; the client-side handle filters calls addressed to other clients
  (`tool-executor/src/client/client-tool-calls.ts:258-265`).
- **Reconnect:** `channelSnapshotPayload()` over `pendingRequests(TOOL_CALL_CHANNEL)` (`:714-723`).
- **Client side:** `clientToolCallsHandle` folds snapshot + live frames into a pending set; each
  item's `.respond(result)` calls `session/respond_to_tool_call` (`client-tool-calls.ts:216-260`,
  `:441-452`). A per-execution abort is a `TODO` (`:229-231`).
- **Status:** `tool:client-call` and `elicitation:elicit` are the two ops the session folds into
  `input_required` (`session/src/harness.ts:2923-2965`).

### 3.7 Answer delivery — the copies

Every answer is the same act: send `{ type: "request-response", correlationId, payload:
{ correlationId, response } }` to the asker's inbox, where `dispatchMessage` resolves the registry
(`base-harness.ts:2201-2213`).

| Copy                                                   | Where                                               | Sends to                                | Swallows `AddressNotFound` | Differs by                                                      |
| ------------------------------------------------------ | --------------------------------------------------- | --------------------------------------- | -------------------------- | --------------------------------------------------------------- |
| `ElicitationHarness.respond`                           | `elicitation/src/harness.ts:430-452`                | `this.address`                          | yes                        | payload `response` is the `ElicitationResponse`                 |
| `ToolExecutorHarness.respondToToolCall`                | `tool-executor/src/harness.ts:480-500`              | `this.address`                          | yes                        | payload `response` is the tool result                           |
| `CallbackToolExecutor.respondToToolCall`               | `tool-executor/src/define-tool-executor.ts:298-318` | `this.address`                          | yes                        | byte-identical to the row above (its docblock says so)          |
| `channels.onRequest(...).respond`                      | `session/src/channels.ts:120-127`                   | **`replyTo` from the request metadata** | no                         | sets `messageId: m_${correlationId}`                            |
| `handleElicitRequest` reply (cross-harness elicit RPC) | `elicitation/src/harness.ts:557-563`                | caller's `replyTo`                      | no                         | the fifth send; answers an `elicit-request` from the MCP bridge |

Wire verbs (`gateway/src/wire/session-extension.ts`):

- `session/respond_to_elicitation` (`:383-405`): `findSession` (live only), casts the session to
  an augmented `elicitation.respond` shape because the gateway does not depend on the elicitation
  package, forwards `{ correlationId, outcome, value?, reason? }` (params:
  `spec/src/wire/params.ts:559-600`).
- `session/respond_to_tool_call` (`:440-451`): `findSession`, forwards `{ correlationId, result }`
  (params: `spec/src/wire/params.ts:636-656`).

They differ only in the target method and the payload type. Note the asymmetry with
`session/set_client_tools`, which remounts a hibernated session (`openSession`, `:412-414`); an
answer to a hibernated session's ask fails with "not found" — consistent, since the ask died
with the process.

The `channels` copy is the general one: it routes by the `replyTo` the asker published, so it
works for any harness. The snapshot already carries `replyTo` (`elicitation/src/harness.ts:
490-494`, `tool-executor/src/harness.ts:717-721`). One verb keyed by `(sessionId, correlationId)`
and routed by `replyTo` would cover every row — **provided the gateway checks that `replyTo` is an
address inside that session** (`<surface>:<sessionId>`); otherwise a client chooses an arbitrary
inbox address. That check does not exist anywhere today because no wire verb accepts a `replyTo`.

### 3.8 The other askers (for completeness)

- `<ToolGate>` / any tree guard that elicits (§2.3).
- App channel RPC: `channels.request` → session `this.request` (`session/src/harness.ts:2914-2921`).
- MCP as client: the elicit bridge sends an `elicit-request` to the elicitation harness
  (`elicitation/src/harness.ts:523-568`); MCP OAuth asks via `installer.elicitation.elicit`
  (`mcp/src/oauth/default-provider.ts:271`, `mcp/src/integration/with-mcp.ts:521`).
- MCP as server: `buildMcpElicit` pushes `elicitation/create` through `sdkServer.request` and
  awaits (`mcp/src/server/projection/elicitation.ts:120-143,180`) — 2025-era only
  (`mcp-latest.md` §3.2).
- Escalation interceptor: a session hop answering a task's ask (§3.5).

---

## 4. The ask table

"Durable" means: does anything survive a process restart. "Memo" means: is a repeated identical
ask answered without asking.

| Ask                      | Who asks              | Who answers                                                 | Where the wait lives                                                  | Key today                        | Durable?                                                                                                   | Timeout                                                              | Cancel                                       | Delivered via                   |
| ------------------------ | --------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------- | ------------------------------- |
| Tool confirmation        | `tool:confirm` body   | any session client, or a hook (`replace` / `ask:false`)     | elicitation registry inside `tool:confirm` inside `tool:dispatch`     | **`toolCallId`** (opId)          | the decision, only with a durable journal (default `MemoryJournal`; ADR 109 proposed); the pending ask, no | annotation → dispatch → executor default → 5 min; **hard** on expiry | dispatch abort, steer (soft denial)          | `respond_to_elicitation`        |
| `ctx.elicit` (tool)      | handler               | any session client                                          | elicitation registry; fiber parked in handler                         | none (fresh ULID)                | no                                                                                                         | per call, default 5 min; `"never"` = 5 min                           | **none** (harness close only)                | `respond_to_elicitation`        |
| `<ToolGate>`             | tree guard            | whatever the adopter's `confirm` does                       | inside the `tool:dispatch` interceptor chain                          | none                             | no                                                                                                         | adopter's                                                            | adopter's                                    | adopter's (usually elicitation) |
| Sandbox permission       | sandbox harness       | any session client                                          | elicitation registry inside `checkPermission`                         | `(kind, target)` via its own ACL | ACL exportable; pending ask no                                                                             | 30 s → fallback decision (deny)                                      | none                                         | `respond_to_elicitation`        |
| Task input               | task work fn          | escalation interceptor on a hop, else root session's client | task's `inbox.ask` (24 h) **and** root's elicitation registry (5 min) | none                             | record says `input_required` + message; the ask is not stored                                              | 5 min at root; 24 h on the chain                                     | task signal ends the chain; root ask lingers | `respond_to_elicitation`        |
| Client-run tool          | dispatch body         | the targeted client runtime (unchecked server-side)         | tool executor registry inside `tool:client-call`                      | **`toolCallId`** (opId)          | result, only with a durable journal                                                                        | `responseTimeoutMs`, else none; → `defaultResult` or hard            | dispatch abort                               | `respond_to_tool_call`          |
| Gate                     | the loop, at tick end | the model (`knob_set`), a predicate, or host `gates/*`      | nowhere — the loop continues                                          | gate name                        | knob value                                                                                                 | none                                                                 | n/a                                          | knob write / `gates/*` command  |
| Channel RPC              | app code              | app code                                                    | session registry                                                      | none                             | no                                                                                                         | per call                                                             | per call                                     | `onRequest(...).respond`        |
| MCP server elicit (2025) | MCP-served handler    | MCP client                                                  | SDK request                                                           | none                             | no                                                                                                         | SDK                                                                  | SDK signal                                   | MCP response                    |

---

## 5. The keyed-ask design, against each kind

### 5.1 What the runtime already gives

- **Memo by opId.** `runOperation` returns the cached terminal for an opId that has one
  (`operation-runner.ts:367-372`). ADR 109 builds durable execution on exactly this and states the
  keys it relies on: `tool:dispatch:${toolCallId}` and the model op's memoized tool calls
  (`docs/proposals/v2/blueprint/109-durable-execution.md:44-82`). It says the request-suspension
  substrate "composes unchanged" (`:128-129`). **That is true for `tool:confirm` and
  `tool:client-call`, false for `ctx.elicit`**: a re-driven handler re-asks, because
  `elicitation:elicit` has a random opId.
- **A second memo table**: `LocalInbox.ask` replays by `messageId` (`local-inbox.ts:222-226`). Not
  stable for escalations (messageIds are stamped fresh).
- **A wire-safe ask shape** already exists: the elicitation channel payload
  `{ mode, message, schema (JSON), hints.kind, metadata, relatedTaskId? }`
  (`elicitation/src/harness.ts:601-618`) is, field for field, an MCP `inputRequests` entry minus
  the key.

### 5.2 Per kind

**Tool confirmation.** Key: `toolCallId` (one confirmation per call; already the opId). Re-run
re-executes: the `tool:dispatch` interceptor chain, validation, `dispatchPolicy`, the
`requiresConfirmation` predicate, `confirmationMessage` and `confirmationPreview` functions
(`harness.ts:1172-1194`) — the preview may be expensive (a diff) but is side-effect free by
intent. Memo: the `tool:confirm` terminal. Client sees: nothing new. **Clean in-process.** Over MCP
2026 confirmation is not agentick's to ask — an MCP client confirms tool calls in its own UI; and
the reply schema is not flat. So over MCP a server-side confirmation should be either skipped (the
client already approved the `tools/call`) or sent as a flat yes/no. Open question 4.

**Client-run tool.** Key: `toolCallId`. Re-run re-executes nothing (no handler). Memo: the
`tool:client-call` terminal. **Cleanest fit of all**: it is already an RPC keyed by call id. It is
also structurally what MCP calls a client-fulfilled `inputRequests` entry (MCP's are elicitation,
sampling, roots — capabilities the client runs). Over MCP 2026 a client tool has no meaning (MCP
has no client-declared tools); it stays an agentick-wire feature.

**`ctx.elicit` in a tool handler.** This is where the design lives or dies. Key options:

| Key                                                | For                                                                                            | Against                                                                                                                                                                                         |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Explicit (`ctx.elicit.confirm("delete-all", msg)`) | stable under refactors; readable on the wire; matches MCP's server-chosen `inputRequests` keys | API change on every sugar method; a loop asking N times must build keys itself                                                                                                                  |
| Content hash (message + schema)                    | zero API change                                                                                | two intentional identical asks collide (a loop "next item?"); interpolated messages (`"Delete ${n} rows?"`) change the key when the data changes, which is arguably correct                     |
| Ordinal within the run                             | zero API change; what MRTR handlers implicitly rely on                                         | positional; ADR 109 rejects positional keys (`109-durable-execution.md:98-106`) — but its objection is to positions across a whole execution's fibers, not within one deterministic handler run |

Recommendation: **ordinal within the handler run, checked by a fingerprint** (hash of mode +
message + schema), with an optional explicit key that replaces the ordinal. On replay, a memo whose
fingerprint differs from the new ask at that position is a typed error ("handler asked a different
question on re-run"), not a silent wrong answer. This keeps the API unchanged for the common case
and turns non-determinism into a loud failure. Moderate confidence.

Scope of the key: **(host scope) + (ask key)**. In-process the host scope is the dispatch's opId,
so the elicit opId becomes `elicitation:elicit:${dispatchOpId}:${askKey}` and the journal is the
memo. Over MCP 2026 a retry is a new request with a new `toolCallId` (the server mints
`mcp:req:${generateId()}` per request, `mcp/src/server/harness.ts:859-881`), so the journal cannot
match; the memo is the answers carried in `requestState` (sealed with the SDK codec,
`mcp-latest.md` §2.3). Hence the key must not contain `toolCallId`.

Re-run re-executes everything in the handler before the ask. Memo needs: the raw response (re-run
the live validator on replay; validators are code) and the fingerprint. The client sees the same
elicitation payload plus a `key`.

**Sandbox permission.** Key: `(kind, target)` — the ACL already is a content-keyed memo for
`*-session` decisions. `allow-once` needs the call scope too: `(dispatchOpId, kind, target)`.
Clean. The keyed-ask design would make the ACL a policy reading the memo rather than a second memo
(and would make `tool:confirm`'s `always` the same thing — today the two standing-grant mechanisms
disagree, §3.3).

**Task input.** Key: `(taskId, askKey)`. The memo should live **on the task record** — today it
holds only the message (`tasks-store.ts:59-97`). Adding `asks: { key, request (wire form),
response? }[]` to the record is exactly MCP Tasks' `input_required` + `inputRequests` +
`tasks/update`, and is what makes "answer after restart" possible: the answer writes the record,
and a re-driven task replays its earlier asks from it. Re-run re-executes the task work fn from the
start (a task is not resumable mid-function today; ADR 68 marks it `interrupted`). That is only
safe for re-run-safe work, the same constraint as MRTR. **Fights** the current model in two ways:
the ask today is routed **up a session chain** (ADR 69) while a keyed task ask is answered **on the
task** (`mcp-latest.md` §5.2 point 3); and the escalation interceptor (a hop answering
programmatically) has no place in a record-held ask unless hops become readers of the record.

**Gates.** Key: the gate name. But there is no wait to replace and no external answer to memoize;
the "answer" is a knob value already durable in the knobs store. **The design does not apply.** At
most, a host-side `gates/clear` is an answer-shaped command. Keep gates out.

**`<ToolGate>`.** Delete it (§2.3); its asks become `tool:confirm` asks.

### 5.3 Where it is clean, where it fights

Clean (high confidence):

- `tool:confirm` and `tool:client-call` are already keyed and memoized by the journal.
- The wire payload of an ask is already serializable and nearly MCP-shaped.
- The session's `input_required` fold is per-op (`session/src/harness.ts:2938-2965`); a keyed ask
  that parks is still an op, so status keeps working in park mode.

Fights (each a concrete failing case):

1. **Side effects before an ask.** A handler that writes a row, then asks "notify the customer?",
   writes the row twice on an unwound re-run. Park mode never re-runs; unwind and durable re-drive
   do. Needs a declared re-run safety signal (`mcp-latest.md` §6.2 point 4, open question 3).
2. **An answer arriving with no live fiber.** Today it is dropped as an unknown `correlationId`
   (`base-harness.ts:2205-2213`). Keyed asks need the answer to **write the memo, then wake a
   re-drive**. In-process re-drive of a session execution does not exist (ADR 109 is Proposed); for
   tasks there is no "restart this task with its recorded answers" path either.
3. **Status in unwind mode.** With no parked op there is nothing for the `input_required` fold to
   count; pending-ness must come from the memo (asks without answers), not from op edges.
4. **Timeouts.** Park mode has a per-ask clock. Unwind mode has none (the client holds the state;
   "Servers MUST NOT assume that clients will fulfill the `inputRequests`", `waiting-requests.md`
   §2.1). Policies such as the sandbox's "deny on 30 s timeout" have no MCP equivalent.
5. **Cancellation is already broken in park mode** for `ctx.elicit`, sandbox and the root of task
   escalations (§3.2, §3.3, §3.5). Keying does not fix it; the dispatch signal must reach the ask
   regardless.
6. **Abort and steer semantics** of confirmation (`aborted` is not a denial; steer is a denial)
   need a memo representation, or a re-run treats a torn-down ask as answered.
7. **Escalation hops answering programmatically** (ADR 69 interceptor) bypass the client; a
   record-held task ask needs an equivalent place for that policy.

---

## 6. Is it one concept implemented four ways?

**Mostly yes, and less than four.** Evidence:

- Confirmation, `ctx.elicit`, sandbox permission and task input all terminate in
  `ElicitationHarness.elicit` with a JSON schema, a message, `hints.kind` and metadata
  (`tool-executor/src/harness.ts:755-766`, `sandbox/src/harness.ts:600-610`,
  `session/src/harness.ts:3263-3273`, `elicit-sugar.ts:325-345`). The client already
  discriminates them by `hints.kind` (`tool-executor/src/client/confirm.ts:119-124`). On the wire
  they are **one concept implemented once**.
- What actually differs is **policy around the ask**, implemented ad hoc in each asker:

  | Policy                | Confirmation                       | Sandbox           | `ctx.elicit`      | Task                          |
  | --------------------- | ---------------------------------- | ----------------- | ----------------- | ----------------------------- |
  | Should I ask at all   | annotations + `tool:confirm` hooks | ACL verdict       | handler code      | handler code + detached guard |
  | Timeout outcome       | hard error                         | fallback decision | `failed{timeout}` | `failed{timeout}` at root     |
  | Standing grant (memo) | relayed, forgotten (`always`)      | remembered (ACL)  | none              | none                          |
  | Abort source          | dispatch + steer                   | none              | none              | task signal (partial)         |
  | Key                   | `toolCallId`                       | `(kind, target)`  | none              | none                          |

- Client-run tools are the same machinery (`BaseHarness.request`, registry, snapshot, inbox
  answer) on a second channel with a different answer type and a different answerer (a client
  runtime, not a person). Treat them as an ask **kind** ("client-call"), not a separate concept.
- Gates are a different concept (§3.4).

So the unification is not "merge four subsystems". It is: **(a)** give every ask a key and a
fingerprint; **(b)** lift the policy table above into one seam the host and the asker configure
(the "seam over setting" rule: a typed `(ask, ctx) => verdict` at the decision point, of which
`tool:confirm` is already the model); **(c)** one answer path and one wire verb; **(d)** make the
host's strategy (park / unwind / promote) a property of the crossing, not of the asker. Confidence:
high on the diagnosis, moderate on (b)'s exact shape.

---

## 7. A tool handler ctx that works in three hosts

Today (`spec/src/data/tool-handler.ts:83-246`): universal `toolCallId`, `signal`, `progress`,
`task`, `transport: "in-process" | "mcp"`; substrate slots `elicit?`, `elicitation?`, `tasks?`,
`resource?`, `tools?`, `responseFormat?`, `mcp?` (connection-shaped, `:276-329`); observability and
ops facets inherited. Optional slots by augmentation of `ToolHandlerCtxExtensions` (`:47`), filled
by `ctxProviders` resolved per dispatch (`tool-executor/src/harness.ts:337-343,1045`): `channels`,
`delegation`, `state`, `code`, `images`/`embeddings`/`decisions`, `sandbox`, `skills`, `completions`
(augmenters: `session/src/channels.ts:21`, `session/src/tools/delegation/augment.ts:11`,
`state/src/augment.ts:58`, `code/src/augment.ts:64`, `model-executor/src/augment.ts:10`,
`sandbox/src/augment.ts:44`, `skills/src/augment.ts:70`, `completions/src/augment.ts:61`). The
render-captured escape hatch `use` arrives beside `ctx` (`:404-410`); the executor passes
`use: {}` (`tool-executor/src/harness.ts:1454`).

What one tool needs to run unchanged in-process, over agentick's wire, and over MCP 2026:

1. **`ctx.elicit` keyed, with the host's strategy behind it.** Same sugar; optional explicit key;
   the memo checked first; unanswered → the crossing's strategy: park (in-process, agentick wire,
   MCP 2025 via the SDK shim, inside tasks), unwind (MCP 2026 ephemeral: end the handler with the
   pending asks; the MCP edge returns `inputRequired`), promote (become a task). The handler never
   branches on transport. Unwind is a typed signal on the failure channel, the same pattern as
   `OperationVeto` / `OperationDefer` (`op-signals.ts:30-56`), caught by the MCP projection — not
   a `deferred` terminal, because a terminal is memoized by opId and would replay on the retry.
2. **`ctx.signal` reaches every ask.** Fix §3.2 first; it is a precondition, not part of the
   design.
3. **`ctx.elicitation` (raw harness) goes.** It is the path that bypasses keys and the sugar's
   flat schemas; one door is enough. (Moderate: some adopters use raw mode for rich schemas; the
   sugar's `form(schema)` covers that.)
4. **A declared re-run safety signal** on the tool (reuse `idempotentHint` / `readOnlyHint`, or an
   explicit flag) that the host reads before choosing unwind.
5. **`ctx.mcp` per request**, `connectionId` / `clientRoots` optional (`mcp-latest.md` §6.4).
6. **`ctx.tasks` unchanged**; promotion uses it. The task's own `ctx.elicit` uses the same keyed
   sugar with the memo on the task record.
7. Unchanged: `progress`, `log`/`trace`/`metrics`, `run`, `tools`, `resource`, the
   augmentation-provided slots.

---

## 8. What this would delete

| Delete                                                                                                                                                                                                                 | Why it can go                                                                           | Confidence                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------- |
| Durable pending-request layer (`RequestResponder` durable half, `RequestStateCodec`, `PendingRequestStore`, `BaseHarness.resume` / `mintRequestState` / `resumeWithState`, registry `onSettle`, `positional-op-id.ts`) | no caller (`waiting-requests.md` §3.3); keyed memo + task record + SDK codec replace it | high                       |
| `<ToolGate>`                                                                                                                                                                                                           | duplicate of `tool:confirm`, weaker (§2.3)                                              | high                       |
| Three of the four answer copies + one of the two wire verbs                                                                                                                                                            | one `answer` routed by `replyTo`, with a session-address check (§3.7)                   | high                       |
| `ctx.elicitation` raw slot                                                                                                                                                                                             | second door around the sugar                                                            | moderate                   |
| `dispatchPolicy` as a separate option                                                                                                                                                                                  | expressible as a guard on a post-validation admission command                           | moderate-low               |
| Guard `defer` for tool dispatch (or give it meaning)                                                                                                                                                                   | no consumer; reads as a failure                                                         | high that it is dead today |
| `TaskRecord.statusMessage`-as-the-ask                                                                                                                                                                                  | replaced by keyed asks on the record                                                    | moderate                   |
| Stale docs: `guardDispatch` in the tool-executor README; `onToolConfirm` comment                                                                                                                                       | drift                                                                                   | high                       |

---

## 9. Open questions for Ryan

1. **Key form for `ctx.elicit`:** ordinal + fingerprint with optional explicit key (recommended),
   explicit key required, or content hash?
2. **Who owns standing grants:** should `tool:confirm`'s `always` and the sandbox's session ACL be
   one framework memo (keyed asks with a "remember" scope), or both adopter policy? Today they
   disagree.
3. **Answer after the fiber is gone:** is "the answer writes the memo and a re-drive picks it up"
   in scope for v2.0? It needs ADR 109's re-drive (Proposed) for sessions and a "restart task with
   its recorded answers" path for tasks. Without it, keyed asks only help MCP 2026.
4. **Confirmation over MCP:** skip server-side confirmation when the caller is an MCP client
   (which confirms `tools/call` itself), or send a flat yes/no? The current reply schema is not
   flat.
5. **Task asks:** answered on the task record (MCP Tasks shape) or escalated to a session (ADR
   69)? Both, by who the crossing's asker is? The escalation interceptor needs a home either way.
6. **`allowedTools` enforcement:** should dispatch refuse a model call to a tool outside the
   per-send allowlist? Today it only hides it.
7. **`defer` on `tool:dispatch`:** delete the arm for tools, or define it (e.g. "this call is
   waiting on input" — which is close to the unwind signal)?
8. **One answer verb with `replyTo`:** acceptable wire break, and is "the address must be
   `<surface>:<sessionId>` of the named session" the right authorization rule?

---

## 10. Evidence index

Code (relative to `packages/`):

- Dispatch: `tool-executor/src/harness.ts` (264-293 commands; 458-500 steer, respondToToolCall;
  714-723 snapshot; 740-829 confirmBody, parkForSteer; 831-1686 dispatchBody), `confirm.ts`,
  `confirmation-schema.ts`, `dispatch-policy.ts`, `define-tool-executor.ts:298-318`,
  `types.ts:97-104`, `client/confirm.ts:119-131`, `client/client-tool-calls.ts`.
- Runtime: `runtime/src/substrate/operation-runner.ts` (367-372 replay; 389-406 assembly; 596-607
  defer), `op-signals.ts`, `base-harness.ts` (860-960 guard; 2201-2213 answer intercept; 2256-2300
  request), `local-inbox.ts:212-252`, `escalation-protocol.ts:55`.
- Spec: `spec/src/data/outcomes.ts:19-58`, `spec/src/data/declarations.ts:34,110-160`,
  `spec/src/protocol/tool-executor.ts:239-249,569-578,652-680`, `spec/src/data/tool-handler.ts`,
  `spec/src/protocol/elicit-api.ts:51-54,102,137-149`, `spec/src/protocol/tasks-store.ts:59-97`,
  `spec/src/wire/params.ts:559-656`, `spec/src/hooks/derivation.ts:133-144,295-298`.
- Loop/session: `loop-executor/src/harness.ts` (1107, 1175-1194, 1541-1640, 1862-1868),
  `session/src/harness.ts` (2914-2965, 3203-3273, 3741-3764, 4547-4562),
  `session/src/channels.ts:21,104-130`, `session/src/lifecycle-projection.ts:331-351`.
- Tree: `compiler/src/tree-interceptors.ts:23-101`,
  `compiler-react/src/react/components/tool-gate.tsx`,
  `session/src/__tests__/tree-interceptors.spec.tsx:1-15,533-545`.
- Elicitation: `elicitation/src/harness.ts`, `elicit-sugar.ts:257-345`, `flatness.ts`.
- Sandbox: `sandbox/src/harness.ts:125-200,553-653`, `permission-schema.ts:43-50`, `acl.ts:87-99`.
- Gates: `gates/src/descriptor.ts`, `controller.ts:340-415,520-616`, `wire-augment.ts`.
- Tasks: `tasks/src/task-elicit.ts`, `executor.ts:40-95`, `harness.ts:600-660`.
- Gateway: `gateway/src/wire/session-extension.ts:383-451`.
- App: `app/src/harness.ts:327-330,3020-3075`.
- MCP: `mcp/src/server/harness.ts:846-911`, `mcp/src/server/projection/elicitation.ts:120-180`.

Docs: `docs/site/specs/waiting-requests.md`, `docs/site/specs/mcp-latest.md`; ADRs 68, 69, 109
(`:44-82,98-106,128-129`), 114, 115 (`:13-29`) under `docs/proposals/v2/blueprint/`.

### What I could not verify

- That a tree interceptor on `tool:confirm` reaches the nested command (inferred from the
  generic forwarder; no test).
- Runtime behaviour of an aborted dispatch with a pending `ctx.elicit` (code reading only).
- Whether the root elicitation of a cancelled task escalation is ever cleaned up before its
  timeout (code reading of `LocalInbox.ask`).
- That `allowedTools` is not enforced anywhere downstream of listing (searched the loop and the
  executor; no other check found).
