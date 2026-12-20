# Foundations map: stateless wire, virtual actors, durable executions

**Status:** NOTE, 2026-12-12, for Ryan. Nothing here is built that is not marked built. It orders work the existing drafts already describe; it does not replace them.

**Reads beside:** `substrate-assessment.md` (2026-11-06), `ledger-adoption-path.md` (2026-10-20), `kernel-on-ledger.md` (2026-10-16) and `kernel-adoption-plan.md` (2026-10-12), all four uncommitted in the main checkout at `~/Documents/agentick/docs/proposals/v2/`; `tools/kernel/` with its `VERDICT.md` and `CHARTER.md`; ADR 109 (`blueprint/109-durable-execution.md`); `execution-resume.md`; `kernel-walkthrough.md`.

## Why this note

The drafts agree on what is wrong and on most of the fix. What keeps stalling is that four questions get asked as one: is the wire stateless (the new MCP) or stateful (the MCP agentick was modelled on), is the server built of actors, is an execution durable, and which runtime owns all of it (Effect or not). They are separate layers. Each has its own prior art, its own invariant and its own next step, and none of the steps needs the runtime question settled first.

## The layers

### 1. The wire: stateless

Every request carries what it needs and names what it is about by id (a session id, a correlation id). Any node can take any request. Nothing depends on which socket a client holds.

- **Prior art.** MCP's stateless transport and its multi-round-trip requests: a server that needs input returns input requests with a sealed `requestState`, and the client calls again with the responses.
- **Where agentick is.** The wire methods are addressed by session id already, but they assume the session is live on the node that receives them (layer 2). The durable request substrate was written for the stateless shape: `PendingRequestRecord.responses` is keyed "exactly as the wire `inputRequests` / `inputResponses` maps (MRTR / SEP-2322)" with a sealed `requestState` handle (`spec/src/protocol/pending-request-store.ts`, `runtime/src/substrate/request-responder.ts`). Nothing on the live path uses it: no caller passes `durable` to `BaseHarness.request`.
- **Invariant.** A request means the same thing whichever node receives it, now or later.

### 2. The server: one virtual actor per session

A session is an actor: an identity, a single writer, a mailbox, private state. Virtual means a caller never creates or destroys it. A message to an inactive actor activates it from durable state, an idle actor passivates, and a directory or lease says which node holds it now. This is what reconciles a stateless wire with stateful agents: the state lives in addressable actors, not in connections.

- **Prior art.** Orleans grains (activation and placement), Cloudflare Durable Objects (one instance per id, storage beside it), Restate virtual objects (keyed, exclusive handlers, a journal, and awakeables: durable promises an outside party resolves later).
- **Where agentick is.** About two-thirds of a virtual actor.
  - Passivation exists: idle eviction (`AppHarness.sweepIdle`, `isEvictable` in `app/src/harness.ts`).
  - Activation exists but is not universal. `app.resumeSession` and `openSession` (`spec/src/wire/find-session.ts`) activate; `session/send`, `session/dispatch` and the dynamic command lane use them. Twelve other session-addressed wire methods look the session up in memory only and throw `SessionNotFoundError` (`gateway/src/wire/session-extension.ts`, `knobs/src/wire.ts`, `completions/src/wire.ts`), among them `session/respond_to_elicitation` and `session/respond_to_tool_call`; `session/abort` is live-only on purpose. More fail or go quiet the same way: `sub/subscribe` for a `session-tree` scope throws, a channel snapshot for a session that is not live is empty, `tasks/cancel` and `live/*` throw `AppNotFoundError`, and a task wake to an evicted session is dropped. A message to an address that is not live is refused by `LocalInbox`, not held.
  - Placement does not exist. Which process owns a session is a fact only that process knows (`AppHarness.registry`). The cluster package wraps the bus, inbox and journal with hash routing; it has no owner per session.
- **Invariant.** Every message addressed to a session reaches exactly one live owner, activating it if needed.

### 3. The execution: a durable workflow inside the actor

One turn is a workflow. Completed steps are journaled and not re-run (memoize and re-drive, ADR 109: an agent loop cannot be replayed, only recorded). A wait on an outside party (an answer, a client tool, a timer, a sub-agent) is a record, not a suspended fiber.

- **Prior art.** Temporal and DBOS for the journal; Restate's awakeables and Temporal's signals for durable waits; the kernel's own asks.
- **Where agentick is.**
  - Built on `feat/crossings`, now in the base Knowify runs: `Operation.memoized`, and `@agentick/journal-ledger`, one stream per operation (substrate-assessment steps 1 and 2). `resumeExecution` with `startTickIndex` re-drives a crashed turn (`execution-resume.md`).
  - Not on the live path: an app gets `MemoryJournal` unless it passes `createLedgerJournal(...)`, and Knowify does not, so memoization does not survive a restart there. Waits are fibers. An `ask_user` holds the execution in memory until a 5-minute timeout ends the question, not just the wait (`elicitation/src/harness.ts`, `DEFAULT_TIMEOUT_MS`). `reconcileInterruption` handles only `running`, so a process that dies while a session is `input_required` orphans the execution.
  - Designed and model-checked, not adopted: the kernel (`tools/kernel/`) parks on asks with a linger, declines at a deadline, takes the first answer, supersedes, sleeps durably and fences under leases (`loop/asks.ts`, `loop/step.ts`, `specs/Step.tla`), and `kernel-on-ledger.md` ports it onto the ledger with the same invariants (`StepOnLog.tla`).
- **Invariant.** Nothing an execution is waiting on lives only in memory.

### 4. The compiler: renderers as projections

Not one of the three, but the reason the runtime question hurts. A renderer that owns state (React hooks holding session state) has to be bridged to whatever owns time in the kernel, and every other renderer would need the same bridge. When session state lives in one Model and compiling is a pure projection of it, a renderer owns nothing durable: React, Solid, Angular or effect/ui become adapters from a tree to output, not runtimes to reconcile.

- **Where agentick is.** The kernel's compiler already has this shape (`agent((ctx) => IR)`, a tracked-read render fixpoint that reads folds and writes nothing; `kernel-on-ledger.md`, "What stays"). The production compiler keeps state in component hooks. The Nov 10 direction put moving that state into one Model first.
- **Invariant.** A renderer can be dropped and rebuilt without losing anything.

## What this means for the runtime question

Bridging hurts wherever two runtimes each own a lifecycle: Effect inside the harnesses with Promise facades over them, hooks holding state the kernel also needs. Once the waits are records (layer 3), activation is universal (layer 2) and renderers own nothing (layer 4), one runtime owns every lifecycle that is left, and which one it is becomes a local decision. The kernel showed plain Node 24 can carry the loop (`VERDICT.md`). Adopting Effect wholesale would also be cheaper then than now. Either way, deciding it first means bridging it to everything that still owns state. `substrate-assessment.md` already holds the interim rule: no new Effect-typed public surface.

## The order

Each step holds one invariant, is useful alone, and has a gate in suites that exist.

| step | invariant                                                 | the work                                                                                                                                                                                                                                       | the drafts it is                                                                           |
| ---- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1    | Waits are records, not fibers.                            | Parked tool calls: an ask that outlasts its residency parks, the execution ends `input_required`, the session passivates, an answer re-drives the turn, a new message supersedes. On the durable request substrate, to the kernel's ask model. | kernel `loop/asks.ts` in the production loop; the walkthrough's `ask:<tick>:<callId>` step |
| 2    | Every session-addressed message activates its session.    | One `activate(sessionId)` in the gateway in place of the twelve memory-only lookups; the inbox holds a message for a session that is not live and the resume door wakes it.                                                                    | substrate-assessment step 4 (the inbox is a stream)                                        |
| 3    | The conversation log is append-only and fenced.           | Timeline over the ledger, one stream per log key, a second driver fails loudly.                                                                                                                                                                | substrate-assessment step 3, ledger-adoption-path stages 1 and 2                           |
| 4    | One owner per session across nodes.                       | Lease with fencing, claimed under the stream head; routing by session id at the gateway; cluster shrinks to bus fan-out.                                                                                                                       | substrate-assessment step 5, kernel-on-ledger's fence                                      |
| 5    | Session state is one Model, committed through the ledger. | Hooks out of the compiler's state; compile is a projection; renderers are adapters.                                                                                                                                                            | the Nov 10 direction; kernel-adoption-plan phases 2 and 3                                  |
| 6    | The wire is the stateless MCP shape.                      | Input requests and sealed `requestState` on the wire; subscriptions become projections of streams. Mostly mapping once 1 to 4 hold.                                                                                                            | none yet                                                                                   |

Steps 1 and 2 are small and in motion. Step 1 needs a durable `PendingRequestStore`; the only one today is in memory (`runtime/src/substrate/pending-request-store-memory.ts`). Whether it is a ledger stream from the start or a store the app supplies is the first decision in the parking blueprint.

## Open for Ryan

- Whether this order replaces the step order in `substrate-assessment.md` or sits beside it. It moves the inbox ahead of the timeline because activation is what users hit (the staging ask that went nowhere on 2026-12-12) and the timeline fence is not.
- Whether the kernel's ask vocabulary (`elicit | confirm | client-tool` kinds, linger per kind, deadline, first answer wins) becomes the production vocabulary as is. The parking blueprint assumes yes.
- Where the four uncommitted drafts should live. They are the best record of the reasoning and exist only as untracked files in one checkout.
