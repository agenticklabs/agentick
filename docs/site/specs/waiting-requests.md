# Waiting requests — what is required, and what we built

Status: research, 2026-10-01. Not committed. Nothing here is built or changed.

## 1. The problem in five lines

Some operations stop and wait for an answer from outside the process: an elicitation, a tool
confirmation, a sandbox permission, a client-run tool. Today every one of them waits on an
in-memory promise inside the harness that asked. On 2026-09-03 a second layer was added to
`BaseHarness` — a pending-request store, a sealed `requestState` token codec and a `resume`
path — to support MCP's new stateless protocol. That layer has **no production caller**; the
question is whether anything requires it, and if so in what shape.

## 2. Requirements

### 2.1 What MCP 2026-07-28 actually requires (primary sources, fetched 2026-10-01)

Sources: the spec's changelog, the multi-round-trip request page, SEP-2322 (the proposal that
introduced it, now marked Final and explicitly "historical — refer to the current
specification"), the Tasks extension overview, and the official TypeScript SDK v2 migration
page. URLs in §8.

**How a server asks the client something mid-request.** Server-to-client requests
(`elicitation/create`, `sampling/createMessage`, `roots/list`) are no longer sent. The spec page
says verbatim: "Servers **MUST** send server-to-client requests … using the MRTR pattern. The
previous pattern of server-initiated requests is no longer supported." Instead:

1. The client calls `tools/call` (or `prompts/get`, `resources/read` — "Servers **MUST NOT**
   send `InputRequiredResult` responses on any other client requests").
2. The server returns a normal result with `resultType: "input_required"`, carrying
   `inputRequests` (a map of server-chosen keys → full elicitation/sampling/roots requests)
   and/or `requestState` (an opaque string). At least one of the two MUST be present.
   **This terminates the original request.**
3. The client gathers answers and **re-sends the original request** with a new JSON-RPC id,
   carrying `inputResponses` (same keys) and echoing `requestState` byte-for-byte.
4. The server either completes or returns another `input_required` (repeat rounds are allowed).

**What state the server may keep.** The pattern exists so that the server keeps _none_. Spec:
"the server processing the retry does not need any information beyond what is directly present
in the retry request." SEP-2322 states the goal is to avoid "a persistent storage layer shared
across server instances" (called "extremely expensive", a reliability and scaling bottleneck)
and avoid sticky load balancing. Its intended programming model is that **the handler runs
again from scratch** on the retry and reads the answers (SEP-2322 §Backward Compatibility gives
the `if request.requestState: state = decode(...)` handler as the new style, and says SDKs
"SHOULD mark [await-style elicitation] as legacy/deprecated"). The SDK v2 docs confirm:
"Handlers re-run from scratch on each retry. Thread prior answers through … `requestState`",
and `inputResponses` "contains only the current round's responses (never accumulated)".

**What the client must echo.** Exactly the `requestState` value it was given, unmodified, only
on the retry of that one request; never on a parallel request; never invent one.

**`requestState` security (normative text of the spec, not the SEP).**

- MUST treat it as attacker-controlled.
- If it influences authorization, resource access or business logic: MUST protect integrity
  (HMAC or AEAD) and MUST reject state that fails verification. May skip integrity only when
  tampering can cause nothing worse than request failure.
- SHOULD include and verify: the authenticated principal; a short expiry; an identifier of the
  originating request (method + digest of salient params).
- These "do not by themselves guarantee single-use. Servers for which a given `requestState`
  must be consumed at most once … **MUST** enforce that invariant server-side."
- Encryption (confidentiality) is not required by the spec text. SEP-2322 said encryption
  SHOULD be used "if tampering is a concern" and that binding to the user MUST be done when the
  state holds user-specific data; the final spec softened principal binding to SHOULD.
  (Our code comments cite the SEP's stronger wording as "MRTR §Security MUST".)

**Resumability and cancellation.** SSE stream resumability (`Last-Event-ID`, event ids) is
removed; "A broken response stream loses the in-flight request; clients **MUST** re-issue it as
a new request with a new request ID." Closing the stream is the cancellation. There is no
protocol-level timeout for an `input_required` round: "Servers **MUST NOT** assume that clients
will fulfill the `inputRequests` or retry the original request." A server that holds state
waiting for a retry that never comes must clean it up on its own clock.

**Long-running work is a different path: Tasks.** SEP-2322 splits tools into _ephemeral_ (no
state accumulated; can restart from scratch — "the vast majority") and _persistent_ (state
accumulated; may keep working in the background). Persistent work uses the Tasks extension
(`io.modelcontextprotocol/tasks`): the server returns a task handle, the task moves to
`input_required`, `tasks/get` carries `inputRequests`, the client answers with `tasks/update`
(`inputResponses`), and "the task must be durably created before sending the response". Once a
task is returned the server "has committed to storing state on the server side" — there is no
going back to the ephemeral model.

**Horizontal scaling, in one sentence.** Ephemeral handlers scale with zero shared state
because the retry carries everything; persistent work is expected to already have a durable
store, and that store is the task record.

**SDK reality.** The official SDK v2 (`@modelcontextprotocol/server` 2.0.0) provides
`inputRequired({ inputRequests })` as the handler return, `ctx.mcpReq.inputResponses` /
`ctx.mcpReq.requestState<T>()` on re-entry, a `ServerOptions.requestState.verify` hook run
before the handler, **and its own `createRequestStateCodec({ key, ttlSeconds?, bind? })`**
(HMAC-SHA256, `{ mint, verify }`). On 2026-era requests the await-style APIs
(`elicitInput`, `requestSampling`) "fail with a typed local error"; on 2025-era connections a
legacy shim converts an `inputRequired(...)` return into real server-to-client requests, so one
handler serves both eras. Our `packages/mcp` is on `@modelcontextprotocol/sdk ^1.29.0`
(`packages/mcp/package.json:141`), which cannot speak 2026-07-28 at all
(`docs/proposals/v2/mcp-era-2026-07-28.md`, "the monolith … tops out at 2025-11-25 forever").

### 2.2 agentick's own requirements

Features that wait for an answer, found in code:

| Feature                                           | Where it waits                                                                                                                                          | How it is answered                                                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.elicit` (form / URL)                         | `ElicitationHarness.elicitForm/elicitUrl` → `this.request(ELICITATION_CHANNEL)` (`elicitation/src/harness.ts:315,372`)                                  | `session/respond_to_elicitation` → `elicitation.respond` → inbox `request-response` (`gateway/src/wire/session-extension.ts:372`, `elicitation/src/harness.ts:430`) |
| `tool:confirm`                                    | rides elicitation (`tool-executor/src/harness.ts` `confirmBody`; ADR 114)                                                                               | same as elicitation                                                                                                                                                 |
| Sandbox permission                                | rides elicitation (`sandbox/src/harness.ts` ~576)                                                                                                       | same as elicitation                                                                                                                                                 |
| Client-run tools with `requiresResponse`          | `this.request(TOOL_CALL_CHANNEL)` inside a `tool:client-call` op (`tool-executor/src/harness.ts:1333`)                                                  | `session/respond_to_tool_call` → `respondToToolCall` (`gateway/src/wire/session-extension.ts:429`, `tool-executor/src/harness.ts:480`)                              |
| App-level channel RPC                             | `channels.request` → session `this.request` (`session/src/harness.ts:2883`, `session/src/channels.ts:104`)                                              | `onRequest(...).respond` → inbox send (`session/src/channels.ts:120`)                                                                                               |
| Task / sub-agent escalation (ADR 69)              | `inbox.ask` up the ownership chain, 24 h bound (`runtime/src/substrate/escalation-protocol.ts:55`, `local-inbox.ts:212`)                                | terminal hop calls elicitation                                                                                                                                      |
| Inbound MCP elicitation (agentick as MCP client)  | `elicit-bridge` → `elicit-request` inbox message → elicitation harness (`mcp/src/client/elicit-bridge.ts`)                                              | same as elicitation                                                                                                                                                 |
| Outbound MCP elicitation (agentick as MCP server) | SDK `sdkServer.request(elicitation/create)` — **not** the substrate (`mcp/src/server/projection/elicitation.ts`)                                        | the MCP client, over the 2025-era connection                                                                                                                        |
| Task `input_required`                             | `TaskWorkContext.awaitingInput(promise)` flips the durable task record (`tasks/src/harness.ts:1386` note; `tasks/src/__tests__/input-required.spec.ts`) | whatever the wrapped promise waits on (in practice an escalated elicit)                                                                                             |

Transports: in-process, WebSocket and HTTP all reach the session through the gateway's
`session/respond_to_*` verbs addressed by `sessionId` + `correlationId`. In a cluster the
answer is an addressed inbox message; `ClusterInbox` forwards it to the node that owns the
address (`cluster/src/wrappers/cluster-inbox.ts:1-30`). So "another server instance received the
answer" is already handled **by routing, not by shared state**, provided the owning node is alive.
(Moderate confidence: routing is tested, an end-to-end "answer arrives on node B, ask lives on
node A" test was not found.)

Restart: a session is never evicted while an execution is in flight
(`app/src/harness.ts:4154`, `isEvictable`), and the session is `input_required` only while
running (`session/src/harness.ts:2905-2920`). So within one process an ask lives exactly as long
as its execution. Across a process restart: ADR 68 makes task records durable; ADR 69 defers the
"durable / cluster / dead-ancestor" tier (T3, `69-request-escalation.md:154`); ADR 109 (Proposed)
makes executions resumable by "memoize-and-re-drive" — completed operations replay from the
journal, unfinished ones run again — and explicitly **rejects** positional replay keys.

### 2.3 MUST vs NICE-TO-HAVE

**MUST (a feature cannot work without it):**

1. **M-live.** A waiting operation receives exactly one answer, or a timeout / abort / cancel;
   a duplicate or late answer is a no-op. Same-process. (All consumers above.)
2. **M-reconnect.** A client that connects or reconnects mid-ask can see the asks outstanding for
   its session and answer them. (Browser reloads; multiple tabs; WebSocket drop.)
3. **M-route.** An answer arriving at any gateway node reaches the node that owns the asking
   session. (Cluster deployments.)
4. **M-authz.** Only a caller allowed to act on the session can answer its asks; an answer cannot
   cross sessions or tenants.
5. **M-cleanup.** Pending asks fail deterministically on harness close, session abort and timeout;
   nothing leaks.
6. **M-mcp-2026, only when agentick serves MCP 2026-07-28.** A tool exposed over MCP that calls
   `ctx.elicit` must surface as `input_required` and complete on the client's retry; any
   `requestState` we emit must be integrity-protected and rejected on failure; and if the retry
   can land on another instance, the retry must be serviceable there. This is a MUST of a feature
   we **do not ship yet** (the SDK we use cannot speak the era).
7. **M-restart-honesty.** After a restart, a session or task must not claim to be waiting for an
   answer that nothing can deliver. (Status projection, ADR 101.)

**NICE-TO-HAVE:**

- **N-survive.** An ask outlives a process restart and is answered after it (rather than being
  re-asked or failing). Real value for long human approvals; nothing currently promises it.
- **N-encrypt.** Confidentiality of `requestState` contents. SEP SHOULD-if-tampering; spec silent.
- **N-single-use.** At-most-once consumption of a `requestState`. Only required "for servers for
  which a given `requestState` must be consumed at most once".
- **N-rotate.** Key rotation for the token key. Operationally sensible; not a protocol requirement.
- Principal + expiry + originating-request binding inside the token: spec SHOULD (becomes
  effectively required if the token carries anything user-specific).

## 3. The current design, mapped

### 3.1 The live path (used by every consumer)

- `BaseHarness.requests` — one `RequestResponseRegistry` per harness
  (`runtime/src/substrate/base-harness.ts:521`): `correlationId → Deferred`, plus a projectable
  snapshot per ask (`request-response-registry.ts:91-183`). Timeout and `AbortSignal` race the
  Deferred; one `Effect.ensuring` evicts both maps.
- `BaseHarness.request(channel, payload, opts)` (`base-harness.ts:2256`) — asks the responder to
  `track` (register), then publishes a `session:channel:<channel>` event with
  `metadata: { requestType: "request", correlationId, replyTo }` and awaits.
- Answers arrive as an inbox message `type: "request-response"`, which `dispatchMessage`
  intercepts and resolves **directly on the registry** (`base-harness.ts:2201-2213`). An unknown
  id is silently dropped.
- `pendingRequests(channel)` (`base-harness.ts:2370`) feeds the channel snapshot that a newly
  subscribing client receives first (`elicitation/src/harness.ts:487`,
  `tool-executor/src/harness.ts:716`). This is what meets M-reconnect.
- Close: `ElicitationHarness.teardown` calls `requests.cancelAll("harness_closed")`
  (`elicitation/src/harness.ts:464`). It is the **only** caller of `cancelAll` in the workspace;
  the tool executor has no teardown and relies on its dispatch abort signal and response timeout.
- Correlation ids are `req:${generateId()}` — ULIDs, time-ordered and not secret. Authorization
  is by address: answers go to `<session>:elicitation`'s inbox through a gateway verb gated on the
  session's owner, and each session has its own registry, so a foreign id is a silent no-op.

**"The same code twice" — actually four times.** Answer delivery is the same inbox send, written
separately in `ElicitationHarness.respond` (`elicitation/src/harness.ts:430-455`),
`ToolExecutorHarness.respondToToolCall` (`tool-executor/src/harness.ts:480-500`),
`defineToolExecutor`'s `respondToToolCall` (`tool-executor/src/define-tool-executor.ts:298-318`,
whose docblock calls itself "identical"), and `channels.onRequest(...).respond`
(`session/src/channels.ts:120-127`). The gateway then has two wire verbs
(`session/respond_to_elicitation`, `session/respond_to_tool_call`) that differ only in which of
those methods they call. Besides the registry there are three more correlation tables for the
same idea: `inbox.ask` (`local-inbox.ts:212`), `ClusterInbox`'s `pendingAsks`, and the MCP
client's elicit bridge.

### 3.2 The durable layer (added 2026-09-03, commit `eacc1fe0d`, +1,664 lines incl. tests)

| Piece                               | File                                                                                                                                                                                                          | What it does                                                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PendingRequestStore` port + record | `spec/src/protocol/pending-request-store.ts` (177 lines)                                                                                                                                                      | Collection store keyed by `correlationId`; record = `{ correlationId, surface, payload: escalation envelope, responses?, round, createdAt, expiresAt?, consumedAt? }` |
| In-memory default                   | `runtime/src/substrate/pending-request-store-memory.ts` (28)                                                                                                                                                  | `MemoryCollection` with prune-on-expiry predicate                                                                                                                     |
| `RequestResponder`                  | `runtime/src/substrate/request-responder.ts` (235)                                                                                                                                                            | `track` (register + persist record before publish if `durable`), `resume`, `mintHandle`, `resumeWithState`                                                            |
| `RequestStateCodec`                 | `runtime/src/substrate/request-state-codec.ts` (170)                                                                                                                                                          | AES-256-GCM over JSON claims `{ correlationId, principal?, round, iat, exp }`, `kid` keyring; `verify` returns `null` on any failure                                  |
| `BaseHarness` surface               | `base-harness.ts:380-389` options `pendingStore`, `requestStateCodec`; `:1103` lazy store; `:1219` responder; `request({ durable })`; `:2382` `resume`; `:2396` `mintRequestState`; `:2405` `resumeWithState` | protected methods every harness inherits                                                                                                                              |
| Registry `onSettle`                 | `request-response-registry.ts:67-74,166-174`                                                                                                                                                                  | lets the responder delete the record when the live ask settles                                                                                                        |

End to end, as designed:

1. **Mint.** A harness calls `request(..., { durable: { class, lineage, ttlMs } })`. The responder
   writes a record **before** publishing (`request-responder.ts:132-147`) and wires
   `onSettle → store.delete`.
2. **Seal.** A transport would call `mintRequestState(correlationId)`; the codec encrypts a
   pointer (`correlationId`), the first `principal` found in the record's lineage, `round`, and an
   expiry (`record.expiresAt` or 10 minutes) (`request-responder.ts:163-180`). Integrity and
   confidentiality: yes (AES-GCM authentication tag).
3. **Resume.** `resumeWithState(token, response, { principal })` verifies, checks principal, and
   calls `resume(correlationId)` (`:189-208`). `resume` first tries the live registry
   (`resolved-live`); otherwise reads the record, writes the answer into `responses` and sets
   `consumedAt`, and returns `hydrated` (`:215-234`). Its docblock states: "Re-driving the
   suspended operation from the journal is the caller's next step."

### 3.3 Who uses the durable layer

**Nobody, outside its own tests.** A workspace search (excluding `dist`, `node_modules`) finds:

- no call of `request` with `durable:` outside
  `runtime/src/__tests__/base-harness-durable-suspend.spec.ts`;
- no call of `resume`, `mintRequestState` or `resumeWithState` outside that spec;
- no production construction of `createRequestStateCodec` or injection of `pendingStore`;
- no code that consumes a `hydrated` outcome and re-drives anything;
- no MCP code that emits `input_required`, `inputRequests` or `requestState` (the MCP package
  is on the 2025-era SDK).

The wire answer path (`respond` / `respondToToolCall` → inbox → `dispatchMessage`) calls
`requests.resolve` directly and never reaches `resume`, so even if a harness opted into
`durable`, an answer arriving after a restart would be dropped as an unknown id before the store
is consulted.

## 4. Requirement-by-requirement verdicts

| Requirement                     | Verdict                                                      | Evidence                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M-live                          | **Met**                                                      | registry + timeout/abort race; `request-response-registry.spec.ts` (8 tests); elicitation and client-tool specs                                                                                                                                                                                                                                            |
| M-reconnect                     | **Met**                                                      | channel snapshot; `elicitation/src/__tests__/pending-snapshot.spec.ts`, `tool-executor/src/__tests__/pending-snapshot.spec.ts`                                                                                                                                                                                                                             |
| M-route                         | **Met by routing, partly verified**                          | `ClusterInbox` forwards addressed sends; no cross-node elicit end-to-end test found                                                                                                                                                                                                                                                                        |
| M-authz                         | **Met structurally**                                         | per-session registry + owner-gated wire verbs; within a session any authorized client can answer, and a client tool's `target` is not checked against the answering client (a policy choice, not a leak)                                                                                                                                                   |
| M-cleanup                       | **Partly met**                                               | elicitation cancels on close; tool executor has no teardown (relies on dispatch abort and `responseTimeoutMs`; with neither set a relay waits on the caller signal only — not verified end to end); escalation `ask` bound is 24 h                                                                                                                         |
| M-mcp-2026                      | **Not met, and the durable layer is the wrong shape for it** | see below                                                                                                                                                                                                                                                                                                                                                  |
| M-restart-honesty               | **Not met**                                                  | a record persisted as `input_required` rehydrates as a "legitimate persisted wait" and is deliberately not treated as interrupted (`app/src/harness.ts:2161`, pinned by `app/src/__tests__/interrupted-callback.spec.tsx:197`), yet no live ask exists after restart and nothing re-asks. The durable layer does not touch this.                           |
| N-survive                       | **Not met**                                                  | the store survives; the waiting operation does not, and nothing re-drives from a `hydrated` record. The "recycle" test (`base-harness-durable-suspend.spec.ts:145`) proves a write to a shared store while the original fiber is still alive; that fiber is then interrupted and its `onSettle` deletes the very record the "other replica" just answered. |
| N-encrypt                       | **Over-built for current need**                              | AES-GCM codec present, unused                                                                                                                                                                                                                                                                                                                              |
| N-single-use                    | **Claimed, not delivered**                                   | `consumedAt` is a read-then-write (`request-responder.ts:224-232`), not atomic; two replicas can both see `hydrated`. `round` is always 0 and is never compared on verify.                                                                                                                                                                                 |
| N-rotate                        | **Over-built for current need**                              | `kid` keyring, unused                                                                                                                                                                                                                                                                                                                                      |
| Origin-request binding (SHOULD) | **Not met**                                                  | claims carry no method or params digest                                                                                                                                                                                                                                                                                                                    |

**Why the durable layer is the wrong shape for MCP 2026 (high confidence).** MRTR's whole point
is that the retry carries everything and the handler starts over. Our layer instead keeps state
server-side (a record in a store) and makes `requestState` a _pointer_ to it. That reintroduces
the shared store SEP-2322 calls "extremely expensive", and it still needs the original fiber to
be alive on the instance that gets the retry — the slow path records the answer but cannot
continue the computation. Meanwhile the SDK we must adopt to speak the era ships its own
`requestState` codec and verify hook and a handler-re-entry model; an agentick-side codec at the
`BaseHarness` layer duplicates it one level too low (MCP wire policy living in the substrate of
every harness — the opposite of "wire constraints live at the wire").

**Where the "pointer + server-side state" shape _is_ right:** agentick sessions and tasks are
stateful by construction — in SEP-2322's terms an agent is a _persistent_ tool ("accessing an
agent" is its own example). The spec's prescribed path for persistent work is Tasks, whose
record already exists in agentick and already has a durable adapter.

## 5. Complexity that serves no requirement today

Roughly 600 production lines and 460 test lines serve no shipped MUST (moderate confidence on
exact counts; from `git show --stat eacc1fe0d` and `wc -l`):

- `RequestResponder` (`request-responder.ts`, 235): everything except a thin forward to the
  registry. `track`'s live half duplicates what `request` did before the commit.
- `RequestStateCodec` (`request-state-codec.ts`, 170): no minting site exists, and the official
  SDK v2 ships an equivalent.
- `PendingRequestStore` port, matcher, prune rule, in-memory backing (`spec/.../pending-request-store.ts`
  177 + 28), plus the store archetype test.
- `BaseHarness` options `pendingStore` / `requestStateCodec`, the lazy getter, slot resolution,
  and three protected methods (`resume`, `mintRequestState`, `resumeWithState`) — inherited by
  every harness, used by none.
- Registry `onSettle` (exists only for the durable delete).
- `positional-op-id.ts` (56) and its proofs (445 test lines): landed with the same commit; ADR 109
  four days later rejects positional replay keys ("thousands of lines building against the grain").
- The four copies of answer delivery and two near-identical gateway verbs (§3.1).

What _does_ serve requirements and should stay: the registry (M-live), the per-ask snapshot and
`pendingRequests` (M-reconnect), cluster inbox routing (M-route), the session's blocked-on-input
fold (status projection).

## 6. Options (no code)

### Option A — Delete the durable layer; collapse answer delivery to one verb

Remove `RequestResponder`'s durable half, the codec, the store port, the `BaseHarness` options and
methods, `onSettle`, and the positional proofs. Keep the registry and snapshots. Replace the four
answer functions with one inherited `BaseHarness.answer(correlationId, response)` (the inbox send)
and one wire verb `session/answer { sessionId, correlationId, response }`, routed by
`correlationId` to whichever harness owns it (the snapshot already says `replyTo`).

- Meets: every shipped MUST. Fixes nothing about restart honesty by itself.
- Cost: negative LOC (~1,000 lines including tests). One wire verb renamed.
- Risk: none to shipped behavior (high confidence — no callers).
- Leaves: M-mcp-2026 and N-survive to be designed against a real consumer (Options B/C).

### Option B — A waiting request is a task in `input_required` (the hypothesis)

Any ask that must outlive its execution or cross a stateless wire becomes (or belongs to) a task:
the task record is the durable "pending" row, `input_required` is its status, the ask payload is
its `inputRequests`, and the answer is a `tasks/update`-shaped call that the task harness delivers
to the waiting work.

Evidence for: ADR 68 already makes the task record the durable source of truth with a Postgres
adapter; `awaitingInput` already flips `working → input_required → working` and persists it
(`tasks/src/__tests__/input-required.spec.ts`); ADR 69 escalation already routes a task's
`ctx.elicit` up to the session; ADR 115 already promotes a tool call to a task lazily when it must
cross a tick ("or a person detached it mid-wait"); and MCP's own persistent-workflow answer is
exactly this (Tasks extension, `input_required`, `tasks/update`). The `PendingRequestStore`
record even embeds the escalation envelope — it is a task record without the task.

Evidence against / limits:

- A task record survives restart; the _computation_ waiting inside it does not. On restart ADR 68
  yields `interrupted`, not "resume with the answer". So B gives N-survive only for work that can
  be restarted from its inputs plus the recorded answer — which is the same re-run constraint
  MRTR imposes, just with server-side state instead of a token.
- Promoting every confirmation to a task is heavy; it should stay lazy (ADR 115's rule), i.e. a
  task only when the ask must outlive the execution or the wire is stateless.
- Session-level asks (a confirmation inside a model turn) are not tasks today; under ADR 109 the
  turn re-drive is the recovery, not task resumption.

Verdict: **right home for durable / cross-instance / long-human-wait asks** (moderate-high
confidence). Not a replacement for the live registry.

### Option C — MCP 2026 at the MCP wire, by re-entry, using the SDK

When the MCP server harness moves to SDK v2: a tool handler's `ctx.elicit` on a 2026-era request
throws a typed "input required" signal; the MCP projection catches it and returns
`inputRequired({ inputRequests })` with `requestState` carrying the answers so far (sealed with
the **SDK's** codec / verify hook, bound to principal and method + params digest). On retry the
projection seeds `ctx.elicit` with prior + current answers, so the handler re-runs and the
earlier asks return immediately. For agent-backed tools (stateful, long), return a Task instead
(Option B) — exactly the SEP's ephemeral/persistent split. On 2025-era connections the SDK shim
turns the same return into real server→client requests.

- Meets M-mcp-2026 with zero server state for ephemeral tools; scales horizontally by design.
- Requires: handlers whose pre-ask side effects are idempotent or keyed (the same constraint
  ADR 109 already lists as its residual). Deterministic ask order within one handler, keyed by ask
  name rather than position, avoids the positional-key fragility ADR 109 rejected.
- Lives in `@agentick/mcp` (+ a small `ctx.elicit` seam in elicitation), not in `BaseHarness`.

### Option D — Keep it, as one service outside `BaseHarness`

If a durable pending-ask store is wanted independent of tasks: one app-scoped `WaitingRequests`
service (store + optional codec) that harnesses call, instead of a slot and three methods on every
harness. Fixes: the layer stops taxing every harness; one place for single-use, prune and
principal checks. Does not fix: nothing re-drives from it; it duplicates the task record (B) and
the SDK codec (C). Recommended only if B is rejected and a non-task durable ask has a named
consumer. Low value today (moderate confidence).

### Recommendation

A now (delete + collapse answer delivery), and fix M-restart-honesty separately (a session that
rehydrates as `input_required` with no live ask should be treated as interrupted, or its asks
re-raised by ADR 109's re-drive). Then C when the MCP SDK v2 migration is scheduled, with B as its
persistent arm. D only on a concrete consumer. Confidence: high that the durable layer should not
stay in its current place and shape; moderate that B + C together cover every future case.

## 7. Open questions for Ryan

1. Is "an elicitation survives a server restart and is answered afterwards" a product
   requirement (for Knowify / Ernesto), or is "re-ask after restart" acceptable? This decides
   whether N-survive is ever a MUST.
2. Should a session that rehydrates with status `input_required` be reported as interrupted
   (today it is pinned _not_ to be), or re-driven so the question is asked again?
3. Is the MCP SDK v2 migration (separate ADR, per `mcp-era-2026-07-28.md` decision 2) planned
   before v2.0? If not, M-mcp-2026 is not a v2.0 requirement at all.
4. For agent-backed tools served over MCP 2026: always return a Task (stateful, SEP-sanctioned),
   or attempt re-entry (stateless, requires replay-safe handlers)?
5. One answer verb (`session/answer` keyed by `correlationId`) instead of
   `respond_to_elicitation` + `respond_to_tool_call` — acceptable wire break?
6. Should the client that a client-run tool was addressed to (`target`) be the only one allowed to
   answer it?

## What I could not verify

- An end-to-end cluster test where an answer lands on a different node than the ask.
- Whether a client-run tool relay with no `responseTimeoutMs` can hang after session close (no
  tool-executor teardown found; depends on dispatch abort propagation).
- The SDK v2 behaviour is taken from its migration docs, not from running it.
- Exact LOC attribution is approximate (one commit also touched shared files).

## 8. Sources

Primary (fetched 2026-10-01):

- MCP 2026-07-28 changelog — https://modelcontextprotocol.io/specification/2026-07-28/changelog
- Multi Round-Trip Requests (normative) — https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr
- SEP-2322 (Final, created 2026-02-03; historical record) — https://modelcontextprotocol.io/seps/2322-MRTR
- Tasks extension overview — https://modelcontextprotocol.io/extensions/tasks/overview (spec: https://github.com/modelcontextprotocol/ext-tasks)
- TypeScript SDK v2, supporting 2026-07-28 — https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28
- SDK release — https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/@modelcontextprotocol/server@2.0.0

Repository:

- `docs/proposals/v2/mcp-era-2026-07-28.md`; `docs/proposals/v2/blueprint/23-mcp-as-harness.md` §"MRTR loop owned by harness"
- ADR 68 `blueprint/68-persistent-tasks.md`; ADR 69 `blueprint/69-request-escalation.md`;
  ADR 109 `blueprint/109-durable-execution.md`; ADR 114 `blueprint/114-tool-confirm-command.md`;
  ADR 115 `blueprint/115-tasks-as-the-background-primitive.md`
- Code and tests cited inline; durable layer introduced in commit `eacc1fe0d` (2026-09-03).
