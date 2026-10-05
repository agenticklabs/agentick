# Week 2b brief — asks, leases, and connectors as the only door

**Status:** DRAFT 2026-10-05, dispatched after 2a is judged. Binds the 2b agent together with
`CHARTER.md` (rules, kill points, week-1 decisions) and `docs/proposals/v2/kernel-walkthrough.md`.

## Thesis for this phase

Every way a message enters a harness is a connector; the inbox is the door. The scheduler is a
connector whose source is the clock over a store of pending deliveries. Host code is a connector
too. One family, one admission seam, one provenance stamp.

## Build

### Connectors harness (kernel, not extension)

- `connector/` — `defineConnector({ name, start(ctx), deliver? })` with `ctx.inbound(message)` =
  `inbox.deliver("session:<id>", Session.Receive, …)` stamped `source.<name>`, `ctx.owner`
  (teardown via `defer`/`using`), `ctx.status`. A `ConnectorsHarness` registry owned by the
  host: `register`, `start` at host start, stop first at host close. Claim to prove: the drive
  cannot be written without it (otherwise it is an extension and the charter says so).
- **Host connector** — `host`: the in-process source. `session.send(...)` is sugar over
  `host.inbound(...)`; its messages carry `source.host` and pass the same `guard(Session.Receive)`
  as every other medium. Test: a guard written once vetoes a host send and a scheduled send alike.
- **Scheduler connector** — `scheduler`: a `SchedulerStore` interface (`schedule({ id, dueAt,
address, op, input })`, `due(now)`, `cancel(id)`; idempotent by id) with a memory driver (one
  timer per due entry, re-armed on hydrate). Delivers through `inbound` at `dueAt` with
  `source.scheduler`. Used by: lease expiry re-drive, `linger` timeouts, ask deadlines,
  `ctx.sleep(until)` (a durable wait step: records the timer, ends the drive; the delivery
  re-drives). Note in the README which drivers the interface admits (Postgres `due_at` +
  LISTEN/NOTIFY, BullMQ delayed jobs, Durable Object alarms) without building them.

### Asks

- `AskRecord { id: "ask:<tick>:<callId>", kind: elicit | confirm | client-tool, address:
{ principal?, connectionId? }, status: pending | answered | declined | abandoned, linger }`
  stored on the execution record; raised as a bus event; `ctx.elicit.form()` inside a tool handler
  writes the ask and unwinds the handler with an `AskPending` rejection.
- **Linger**: the drive races `answerArrived | timeout(linger) | connectionLost`; an answer in
  time commits and the handler continues in this drive; otherwise the drive ends
  `input_required`. Defaults: `client-tool`/`confirm` linger while the asking connection is
  alive (bounded); `elicit` briefly; connector-routed asks linger 0. The timeout is a scheduler
  entry, not a bare `setTimeout`, so it survives the drive ending.
- `Session.Answer` operation: guard admits the ask's address (principal) or the owner; first
  answer wins; commits to the ask's step; a new drive starts only when **no pending asks remain**;
  `required: false` + deadline auto-declines via the scheduler; a decline is an answer.
- **Siblings**: an ask is not a failure — parallel tools finish and commit; then the drive ends.
- **Re-drive of an asking handler**: the handler re-runs from the top; `ctx.elicit` returns the
  memoized answer; effects before the ask must be in `ctx.tool.step`. Test the honest cost: a
  counter before the ask increments twice unless stepped.
- **Supersede**: a new `Session.Receive` on a session whose execution is `input_required` marks it
  `abandoned`, each pending ask `abandoned`, and appends a synthetic `tool_result` for every
  `tool_use` with no result ("cancelled: the conversation moved on") before the new execution
  starts. Test: the provider-shaped history has a result for every tool_use.

### Leases and two-host resume

- `lease: { host, until }` on the execution record; `hydrate` acquires or forwards; expiry
  (scheduler entry) makes the execution claimable; a stale host's late commit is rejected
  (compare-and-set on lease).
- Test: host A drives to tick 7 with one idempotent and one non-idempotent tool in flight, dies
  (owner disposed with grace 0, no commits after); host B acquires after expiry and re-drives:
  render/model memoized, idempotent tool re-runs, non-idempotent yields the synthetic interrupted
  result, tick 8 proceeds. Same test as 2a's single-host resume, across two `Host` instances
  sharing memory stores.

### TLA+

- `specs/Step.tla`: two hosts, one lease, crash at any point; properties: an effect step runs at
  most once (never twice across hosts), never skipped (a succeeded execution has every step),
  a lease is held by at most one host, stale commits are rejected. Negative control: remove the
  compare-and-set and the model must violate at-most-once.
- `specs/Fixpoint.tla` or a property test: monotone post-collection ⇒ termination within
  `MAX_PASSES`; a non-monotone step reaches the cap.

## Oracle additions

Kernel-specific claims, each an `it`: one guard governs host and scheduler sends; a scheduled
message delivers at `dueAt` and once after hydrate; `ctx.sleep` ends the drive and the delivery
re-drives at the right tick; linger answered in time continues the same drive (one drive in the
journal), linger expired ends it (`input_required`); the second answer to an ask is rejected;
supersede leaves a provider-shaped history; the two-host resume above; the stepped-vs-unstepped
counter.

## LOC

≤ 600 new non-blank production lines across `connector/`, `scheduler/`, asks in `loop/`, leases in
`host/`. Over 2× is the week-3 kill point.

## Kill-point watch

Can asks with linger be exactly-once under the lease model without a replay engine? Does the
scheduler fit `defineConnector` unchanged, or does it need a second shape? Does supersede need
anything the timeline store cannot express?
