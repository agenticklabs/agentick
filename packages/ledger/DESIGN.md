# The ledger, as it is

This is the document the code answers to. It states what a ledger is, stripped of our
vocabulary, names the prior art for each part, and fixes the concerns that decide whether the
thing is correct and whether it can be run for years. Everything else in the package — the
contract, the store seam, the engine, the tests, the TLA+ models, the store-author guide — is
derived from this page and must cite the concern it serves. A change that cannot be traced here
is wrong, or this page is. A claim on this page that nothing in the tree backs is wrong too; the
Test and Model clauses name what exists, not what should, and `specs/check.sh` fails when a model
or control named here is missing.

The third review (2026-10-15) found eight defects and a weak test suite; every one traced to a
concern left implicit. The fourth review found the eight concerns right for correctness and
silent on what happens _to_ a store over years: evolution, operability, enumeration, causality.
Those are concerns 9–12. The fifth review found this page stale against its own models in both
directions and concern 12 promising more than the contract carried. This page exists so neither
kind of gap can hide again.

## What the thing is

A **ledger** is a set of **streams**. A stream is a sequence of **entries** at positions
`0, 1, 2, …` with no gaps, which only grows. An **append** adds one contiguous batch of
entries to one stream, conditioned on what the writer believes the stream currently is.
Exactly one writer wins a position; a position, once written, holds its entry for as long as
the world it was written in lasts.

That is the whole object: a replicated log with a compare-and-set on its tail. The prior art
is everything built on that shape — Paxos/Raft logs, Kafka partitions, Postgres WAL,
KurrentDB streams, Message DB, FoundationDB's versionstamped keys — and the lessons of that
art are the concerns below. We did not invent any of them. We got hurt by every one we
skipped.

A ledger puts **safety** in storage and leaves **liveness** outside. Who gets to append, when
to retry, who drives a workflow — leases, schedulers, timers — can be wrong and waste work;
they can never corrupt state. That split is what lets a durable-execution runtime, an event
store, an outbox or an audit log be built above with no new safety argument of their own.
What the ledger does promise about progress is stated at the end, as the one liveness section.

## The twelve concerns

Each concern has an invariant (what must hold), the prior art it comes from, what it obliges
the **store** to provide, what it obliges the **engine** to do, which **test** fails if it is
broken, and which **model** proves it necessary. Concerns 1–8 decide correctness; 9–12 decide
whether a store can be operated, evolved and built on. Review findings are cited where they
are the symptom.

### 1. Identity

**Invariant.** Every value the fence compares names exactly one thing across the entire
history of the ledger, failovers, restores and handoffs included.

- A stream's head is `(epoch, next, lastHash)`. Not `(next, lastHash)`: a lossy failover
  can truncate a stream back to a byte-identical `(next, lastHash)`, and a commit planned
  against the old head then lands in the new world (review 3 D1/W1, reproduced in TS and
  TLC). Prior art: Raft term, Paxos ballot, Postgres timeline ID, Kafka leader epoch,
  Viewstamped Replication view number. There is no replicated log without one.
- **The epoch belongs to the partition.** A store with one epoch for every partition is the
  degenerate case. A lossy failover, a restore from backup, or a handoff of the partition to
  another cell moves it on; a router over cells fences one partition without touching the
  others. Cursors already carry the epoch of their partition; so does every head read.
- **The epoch is bound to the backend's own generation, and detected by the store, never by
  an operator remembering a step.** Where the backend has a generation — the Postgres
  timeline ID, a generation file beside a SQLite file — the store persists it beside the epoch and
  refuses to serve when the two disagree (review 4, operations B1: promotions and restores run
  no hooks). Moving the epoch and recording each partition's fork point is one operation. A
  store that cannot detect that it lost history declares at most `durability: "host"`;
  `"failover"` is honest only under synchronous replication with promotion restricted to
  in-sync standbys, and means an `ok` survives the promotion without an epoch event. A
  restore from backup is a lossy failover and goes through the same operation, followed by
  verification of every stream's chain against its head.
- **The ledger has an identity, and so does each lineage of it.** A store chooses a `storeId`
  once at creation; it is part of `Guarantees` and of every cursor, and the store refuses a
  cursor from another store as `invalid-cursor`. The epoch is never reset: a restore carries
  the backup's epoch and moves it on. But a restore from a backup older than the last epoch
  move restarts below the epochs clients hold cursors in, and after any restore the live world
  and the restored one can reach the same epoch number, so an epoch number alone cannot tell
  which world a cursor is from. Cursors therefore also name the lineage (the generation) they
  were issued in, and a store keeps the fork points of every lineage it has been: a cursor
  from an earlier lineage is judged against that lineage's forks and where it ended; one from
  a lineage the store does not know, or from an epoch the partition has not reached, is
  `CursorStale` from the oldest retained — it is exactly the consumers who outlived a restore
  who hold such cursors, and a caller-bug error would give them no way on (Kafka's KIP-320
  made the same call). Prior art: Postgres timeline history files, which record where each
  timeline left its parent; Raft and Kafka keep the epoch floor outside the restorable data
  (an allocated term, a controller's epoch), which a single-file store has nowhere to keep, so
  the lineage goes into the cursor instead. What remains is the operator's, and the README
  says so: a file restored beside its own generation file is a copy the store cannot tell
  from the original, and a lease fenced off after the backup is not fenced off in the
  restored store.
- An append is named by its `writeId`, chosen by the caller, never derived from content. Two
  hosts replaying one deterministic run produce identical bytes; only the writeId says they
  are two attempts at one append rather than two appends. The positive rule a durable runtime
  needs: a writeId is derived from the logical identity of the attempt — run, step,
  attempt class — so two hosts replaying one run choose the same writeId and only one lands.
  Prior art: Kafka's producer idempotence, Stripe's `Idempotency-Key`, Temporal request IDs.
- An entry is named by `(stream, seq)` and its content by `hash`, which chains to its
  predecessor and binds the entry's frame: type, data digest, meta digest and presence,
  writeId, snapshot flag. The hash is SHA-256. It is not negotiable for speed (see §Hashing):
  a client who can craft a collision in a weaker hash can make a different prefix satisfy a
  `lastHash` fence.
- The three parts of the head guard different things, and the model shows it. Within one
  epoch a log only grows, so its length fixes its prefix: `next` is enough while the epoch is
  honest. `lastHash` is the defence for a store whose epoch missed an event — a restore it
  did not count — and the epoch is the defence `lastHash` cannot give, because a rolled-back
  prefix hashes the same. Dropping the hash breaks the chain (`EngineCasOnNext`); dropping
  the epoch breaks truthfulness (`EngineHeadOnly`).

**Store.** `load` returns the partition's current epoch. `commit` takes the epoch the write was
planned in and returns `false` if the partition's epoch differs; that `false` certainly wrote
nothing. The epoch is bound to the backend generation and persisted with `storeId`; a cursor
of another store is refused. **Engine.** Treats "epoch changed" exactly like "head moved":
the planned commit can never land. **Test.** Seam: a commit with a stale
epoch returns `false` and leaves no trace; a forged `lastHash` returns `false`; a cursor from
another store is `invalid-cursor`. Simulation: a failover-capable store, and the oracle checks
every definite result against the whole feed _after_ all late commits are delivered, and that
no commit planned in a dead epoch ever lands. **Model.** `EngineOverStore`:
`Matches(m) == log = m.ifHead /\ m.epoch = epoch`; controls `MatchesNextOnly` and
`MatchesHeadOnly` violate `ChainIntact` and the "forever" `NoFalseConflict` respectively.

### 2. Atomicity

**Invariant.** One append is one conditional write: the head, the entries, the receipt, the
archive marker, the stamp and the feed row land together or not at all, and only if the head
is still the one named.

- The write is the only place the store decides anything, and the decision is a single
  comparison. Everything else — fence, replay, seal, archive, limits — is decided by the
  engine from values the store returned. Prior art: Message DB's `write_message` function,
  DynamoDB `TransactWriteItems` with a condition, FoundationDB's conflict ranges.
- "All or nothing" includes the feed row and the archive marker (whose timestamp concern 4's
  reclaim depends on). A feed row visible before its commit or an entry without its receipt
  breaks concerns 3 and 4.
- A redaction is one conditional write too: the nulling of `data` and the `$redact` audit
  entry land together, under the same fence. It is the one entry a seal admits, so "sealed" is
  the head's flag and never "the last entry is a seal" (`SealedLastOnly`); it is exempt from
  the stream limits and happens once per position — a position already nulled is `already`
  and writes nothing — so a stream grows by at most one audit entry per redactable position;
  and it frees the bytes it nulls from the stream's retained count. Its writeId is the
  ledger's (`$redact/<seq>`), which is why `$` is reserved on writeIds as well as names and
  types.

**Store.** `commit` is one server-side step: a plpgsql function in autocommit, a
`BEGIN IMMEDIATE` transaction, a transactional write. It never returns `true` for a partial
write and never leaves rows behind on `false`. **Engine.** Nothing: it trusts `true`.
**Test.** Seam: of many concurrent commits from one head exactly one returns `true`, the
others leave nothing; a refused commit leaves no entries, receipt or feed rows; a redaction and
its audit entry land in one step. Conformance: `redact` returns `redacted`, `already` or
`reclaimed`, frees the nulled bytes, fits a stream at its cap once per position, and is refused
for the ledger's own entries. **Model.** `Ledger.tla` `AtomicBatch`, and `SealedIsFinal` with
a `Redact` action; control `SealedLastOnly` violates it. `FeedSequencer` `OnlyCommitted` and
`NoSkippedRead` with allocation and visibility as separate steps.

### 3. Visibility

**Invariant.** For every read, what it must reflect is stated, and it is one of two models;
a wakeup is only ever for something a reader can read.

- **Head reads are linearizable, per stream.** `load` and `readStream` observe every commit
  to that stream that has taken effect, whether or not its reply was received. The engine's
  settling rule — "the head moved and there is no receipt, so my commit cannot land" — is
  only sound under this (review 3 D2). Nothing promises a snapshot across streams, and
  nothing should. Prior art: Paxos and Kafka read from the leader; DynamoDB needs
  `ConsistentRead`. A head read is never served by a standby.
- **Head and receipt come from one read.** Read separately, a receipt written between the
  two reads produces a false `conflict` (`EngineSplitLoad`).
- **Feed reads are monotone, gapless, and may lag.** A reader never passes a position a
  later read would return, and each stream's entries arrive in seq order. The feed need not
  reflect an append the moment it returns; a sequencer that numbers commits after the fact is
  a correct store. Per stream, the feed is prefix-consistent with `read`: a projection's view
  of a stream is always a prefix of it, and per-stream `seq` is the comparable coordinate a
  projection uses for read-your-writes, since cursors are opaque. Prior art: Kafka's
  high-water mark, Postgres logical decoding's confirmed flush LSN, KurrentDB's `$all`.
- **A partition is behind a cursor when a _sequenced_ position exists past it.** A committed
  row not yet sequenced is not a position; it is `lagMs` and health, never a wakeup. Counting
  pending rows as "behind" makes every waiter on a lagging store spin for `lagMs` after each
  commit (review 4, found twice). `caughtUp` means no sequenced position past `next` at the
  time of the read. A durable store wakes waiters from its sequencer, once per batch, and the
  sequencer is part of the store's liveness (concern 12).
- **Order across streams within a partition is promised:** if append B started after append A
  returned, B's position is greater than A's. The memory store numbers in commit order; a
  sequencer orders a snapshot by `(committedAt, stream, first)` with the stamp taken inside
  the commit step on one primary. This is what makes a `+` family's feed respect the order its
  writer observed, and "all entries of my children" a plain projection.
- `info` is a head read and therefore reflects every returned append. `read` verifies what it
  returns — `dataHash` against `data`, and the chain within the page — because the hasher is
  owned and costs a microsecond per kilobyte; `readAll` verifies `dataHash` on every entry,
  since the chain is per stream and is `read`'s to check.

**Store.** States which connection serves head reads; implements the feed so that a position
once returned is never skipped; `behind` compares cursors against sequenced positions.
**Engine.** Verifies reads (`verify.ts`); nothing else beyond consuming the values. **Test.**
Seam: `load` during a racing commit sees head and receipt together or neither; feed assertions
wait for the feed; `testing/lagging.ts` wraps any store in a feed that trails its commits and
proves `wait` does not spin and `caughtUp`/`lagMs` mean sequenced positions; a store handing
back a feed entry whose data does not match its hash is `LedgerCorrupt`; a stale-replica
`load` fault in the simulation must fail the oracle. **Model.**
`EngineSplitLoad`; `FeedSequencer` `NoSkippedRead` with visibility separate from allocation
(`FeedAtCommit`), and `CausalOrder` with its control.

### 4. The idempotency window

**Invariant.** A writeId is recognised for exactly as long as its receipt exists, the
receipt lives exactly as long as the append's entries, and
`retention > deadline + clock skew(engine, store) + max in-flight delay + caller retry horizon`.

- Receipts are the dedupe table and they are not separate state: they are reclaimed with the
  archived entries they describe, whole appends at a time, once `retention` has elapsed since
  archiving, by a sweep that does not depend on the stream being touched again: it runs on
  any call to the store once something is due, and a durable store runs it on a schedule as
  well. `health()` reports what is due and when the sweep last ran. Receipts are scoped per
  stream. Prior art: Kafka's producer-state snapshot, Message DB's
  per-stream position check, Temporal's history-bounded dedupe.
- The engine checks the first term (`retention > deadlineMs`) and refuses a store below it;
  the rest is the operator's margin, sized in days because clocks step by minutes and
  failovers take tens of seconds.
- **The inequality is measured on the store's clock, and clocks step.** Reclaim and trim are
  monotone in position: time selects a position, and nothing below the newest retained
  position is ever missing — never "drop the rows whose timestamp is old", which skips
  positions when a stamp is out of order (review 4, operations B6). Stamps and the sweep's
  horizon come from the store clock held to the monotonic clock's pace, so a wall clock that
  steps forward reclaims nothing before the monotonic clock allows — within one handle: across
  handles and restarts the pace is re-anchored and the retention margin is the guard. The hold
  is capped at an hour, past which the wall clock is taken for a host that slept with its
  monotonic clock halted (Linux `CLOCK_MONOTONIC`), and `health()` says how far the two have
  parted (the SQLite store's `clockSkewMs`) and how far the newest stamp is ahead of the clock
  (`stampsAheadMs`); a clock handed to the store is trusted as it is. A refusal
  that re-arms at the next sweep would only delay the early reclaim by one interval, so it is
  not the mechanism. Feed retention counts from sequencing, so a long sequencer outage does not
  shorten what a reader can still read.
- Replay is by writeId, never by content (`LedgerReplayByContent`). A replay also checks the
  receipt's digest, `first` and `prevHash` against the request, so reuse of a writeId for a
  different append is refused as misuse, not accepted as a replay.

**Store.** Keeps one receipt per append in the same consistent read as the head; reclaims
only after retention and only below a position; declares `guarantees.retention`; runs the
sweep itself. **Engine.** Refuses a store with `retention` below the deadline; replays before
any refusal. **Test.** Conformance with an injected clock for every store: reclaim never before
retention, the snapshot and its receipt survive, a fenced retry after reclaim degrades to
`archived`, an unfenced one is a new append; the reclaim backlog shows in `health()` until a
sweep runs; a partition whose whole feed aged out reads as empty, not `trimmed`. Simulation
oracle: each writeId once, over the whole feed including archived history, with a reader that
sleeps past retention and rebuilds. **Model.** `Ledger.tla` `AtMostOncePerWriteId`,
`ReclaimAllowed` with its control; `Retention.tla` is the clock form of the inequality, strict
at the boundary: `RetentionShort.cfg` lands a writeId twice at equality.

### 5. Determinism

**Invariant.** The engine's append path is a pure state machine. Every effect — a store call,
the clock, a random draw, a hash, a sleep — goes through an environment it is given, so a run
is a function of its inputs, and the machine's transitions are its observable events.

- This is what makes a simulation reproducible from a seed, and it is the only thing that
  does (review 3: five runs of one seed gave five traces). Prior art: FoundationDB's
  simulator, Antithesis, TigerBeetle's VOPR.
- It is also what makes the model and the code the same object. `EngineOverStore.tla` has
  actions; the engine has transitions; the correspondence table in `specs/README.md` lists
  them side by side, and an action with no transition, or the reverse, fails review. The
  machine is `step` in `machine.ts` — a total, pure function from state and input to state,
  effect and what it says — and `run` in `engine.ts` is its interpreter; `info`, `read`,
  `readAll`, `wait` and the lane are single calls outside it.
- And it is what lets TLC check the code: a recorded run of the engine is a sequence of
  observed events, and `EngineTrace.tla` accepts it only if the model has a behaviour for it
  (`specs/EngineTraces.tla`, twenty-three scenarios over scripted stores, regenerated by
  `pnpm traces`). Its first run found the model, not the code, wrong: `Start` fused the
  caller's prefix read with the request.
- `env.now` is **monotonic**: the engine measures intervals and never needs wall time. A
  wall clock that steps back stalls every lane; one that steps forward settles everything at
  once (review 4, operations B6).
- Hashing is synchronous so it can live inside the machine (§Hashing).
- **Observability is the machine made audible** (concern 12): one `observe` sink receives
  every transition as a typed event with its correlation; nothing is instrumented twice.

**Engine.** `createLedger(store, env?)` where `env` is
`{ now, random, hash, sleep, observe, budget }` with production defaults; the engine owns no
timer, no PRNG and no `crypto` import. The machine's states are `load`, `commit`, `settle`
and `done`; its inputs are what the store and the clock answer (`loaded`, `loadFailed`,
`replied`, `refused`, `unknown`, `deadline`); its effects are what the interpreter performs
(`load`, `again`, `commit`) or returns (`return`, `fail`, `raise`), with `backoff` on
`again` naming the one backoff rule. **Test.** `machine.spec.ts` is the table: every phase
against every input. The simulation supplies a seeded scheduler as clock, timer and
randomness, releases one store call at a time, and asserts that the same seed gives the same
**steps and outcomes**. Reachability counters assert every path it checks is reached.
**Model.** The transition table _is_ the model's action list, and `EngineTrace.tla` checks
the code's recorded runs against it.

### 6. Wakeup discipline

**Invariant.** A waiter arms its notification before it checks the condition, the
notification is only a hint, and a hint that is always true is a spin.

- Notifications are edges. Check-then-arm loses every edge that falls between the two (review
  3 W2). Prior art: condition variables, futex, Postgres `LISTEN` before the query.
- The second clause is concern 3's: a wakeup for a pending row that cannot be read is a hint
  that stays true, and the waiter spins. `wait` wakes for sequenced positions.
- Under a lossy failover a cursor past the fork raises `LedgerCursorStale` from `behind`, and
  `wait` rejects with the fork; the waiter rebuilds (concern 10).

**Store.** `wait(cursors, signal)`: arms, then checks the cursors itself, resolving at once if
any is behind; woken from the sequencer. **Engine.** Treats `wait` as a hint and re-reads;
wraps it like every other read; polls if the store has no `wait`. **Test.** Seam: a commit
landing while `behind` is in flight still wakes `wait`, asserted _before_ any timeout can
resolve it (a test whose wait is resolved by its own timeout cannot fail — review 4, red team).
`runLaggingConformance`: one `waitArmed` while a row is pending, a wakeup once it is sequenced.
**Model.** `WaitWake.tla`: `Wakes` fails on check-first, passes on arm-first.

### 7. The boundary

**Invariant.** Every input — a caller's request, a store's answer, a store's declarations — is
parsed into an owned value in one pass before use, and never read again from where it came.

- Validation that reads a property twice can be lied to between reads: an array with its
  own `map`, a view with its own `byteLength` (review 3 D4). The remedy is one pass that
  produces the internal representation and then checks _that_. Prior art: "parse, don't
  validate"; capability-style ownership of request buffers. The lane slot is taken in the
  same synchronous pass, so appends from one caller land in call order (review 3 D3).
- **Store answers are inputs too.** A head with a 31-byte hash, `lowWater > next`, a receipt
  for another writeId or one ending at or past `next`, an entry whose `dataHash` is not the
  hash of its data: each is `LedgerCorrupt`, parsed once at the seam, never flowing into the
  chain.
- **Store declarations are checked once** at `createLedger`: `partitions` a positive integer;
  `limits` finite, soft ≤ hard, and **the portable floor enforced on `entryBytes`,
  `batchEntries` and `batchBytes`** — the limits a caller writes against — while stream
  limits are the store's own declaration; `retention` positive and above the deadline;
  `formats` known (concern 11); the hasher SHA-256.

**Engine.** `ownAppend(request)` synchronous inside `append`; `verify.loaded`, `verify.slice`
and `verify.page` on every store answer; `assertStore` once. **Test.** Conformance: data and
meta mutated after `append()` returns are not what lands; a request's properties are read once,
so a getter that changes its answer changes nothing; appends land in call order; every validation boundary at its edge (255/256, 512/513, 31/32/33); a store answering an
impossible head is `LedgerCorrupt`; a store below the entry/batch floor is refused at
construction. **Model.** None: a property of a sequential program; the mutation suite is its
check.

### 8. Bounds

**Invariant.** Every queue has a cap in depth and in time, every append has a deadline that
starts when it is accepted, and overload is reported as a definite "wrote nothing" before
anything is sent. Reads are bounded by the store.

- The engine held 459 MB for 2,000 queued appends and would hold more (review 3). The
  primitive is admission control: a budget of in-flight bytes and lane depth, and refusal
  when it is spent. Prior art: Kafka's `buffer.memory` and `max.block.ms`, gRPC flow control.
- A retry budget is a deadline, not a count, and **the deadline starts when the append is
  admitted**, so a caller's observed latency is bounded by it, not by `laneDepth ×
deadlineMs` (review 4, requirements). An append takes an `AbortSignal` so a caller — a
  runtime shutting down — can withdraw one that is still queued.
- The refusal is honest: `LedgerUnavailable` means "this call wrote nothing", and a request
  refused at admission has sent nothing.
- Disposing the ledger ends the retrying too: a call in flight stops at its next attempt and
  settles, so disposal never spins the store (review 5 found 250k round trips in two seconds
  when the backoff was cut short and the loop was not).
- The engine bounds appends. `info`, `read`, `readAll` and `wait` are single store calls; the
  store bounds every call and throws, since the engine has no timeout of its own.

**Engine.** `env.budget` of `{ inFlightBytes, laneDepth, deadlineMs, backoff: { baseMs,
capMs }, pollMs }` with defaults; refusal is synchronous; the clock starts at admission.
**Test.** Conformance: the (N+1)th append over the budget is refused at once with nothing
written; a failed append releases its slot and bytes; a contended stream completes within the
deadline or fails as unavailable; an aborted queued append never reaches the store; a retrying
append makes at most one more round trip after `dispose()`. A probe with a stalled store and
N callers holds in-flight bytes at the cap. **Model.** None; bounds are liveness under load and
are measured.

### 9. Causality and forwarding

**Invariant.** Within one stream the feed is prefix-consistent with `read`. An append caused
by a feed entry is made exactly once: the forward's writeId is a function of the source
entry's identity `(stream, seq, hash)`, its receipt outlives the source's feed row, and the
forwarder's cursor advances only after the forward returned.

- The outbox pattern, made precise. Receipts live as long as entries; archived entries are
  reclaimed `retention` after archiving, which is after they landed; feed rows are trimmed
  `retention` after sequencing. So inside one ledger a forward's receipt outlives the feed row
  that could cause its re-delivery, and exactly-once forwarding needs no further state. Across
  ledgers it needs `retention(target) ≥ retention(source)`. Prior art: Kafka transactions'
  consume-transform-produce, Debezium's outbox, Temporal transfer tasks.
- WriteIds are ≤ 255 bytes and names ≤ 512: a forward's writeId is a digest of the source
  identity, never the concatenation. Including the source `hash` means a re-landed _different_
  entry at the same seq after a lossy failover is forwarded again rather than deduped away.
- Cross-stream order within a partition is concern 3's promise, restated here because a family
  projection depends on it.

**Store.** Nothing new: "a feed row never outlives its entry" is already an obligation.
**Engine.** Nothing. **Test.** Clocked conformance: a forwarder re-run from its old cursor after
the target archived and reclaimed replays while the source row is retained and is told
`trimmed` once it is not, so it never lands a duplicate within one ledger; a cross-ledger
forward with shorter target retention lands twice, and the test says so. **Model.**
`Forward.tla`: two streams, a forwarder with a crash-anywhere cursor, `Ledger.tla`'s reclaim;
invariant `ForwardedOnce`; control `ReclaimAnytime` violates it.

### 10. Naming and enumeration

**Invariant.** A stream's name is its identity for life; the name space is flat UTF-8 with
two conventions the kernel reads — `category/…` for the feed filter and `…+…` for the
partition key — and `$` is the kernel's, on names, types and writeIds. Every stream in a
partition is enumerable from the store in one order, code-point order, and a consumer that
fell past retention is told it lost history, not shown how to carry on.

- Nothing listed streams. A projection that hits `trimmed` could not rebuild; a runtime could
  not find its runs after losing its index; "children of X" had no answer; and the only
  layer-side substitute is a registry stream appended with `"any"` on every creation — the hot
  fan-in the README forbids (review 4, found twice). Prior art: Kafka `listTopics`, KurrentDB
  `$streams`, Message DB category streams.
- `category` is the first path segment; a prefix filter generalises it (`category` is the
  prefix `name + "/"`), and `run/<id>/…` families become plain filters.
- `trimmed` is a **rebuild event**. The feed before `from` is gone; a projection that
  continues from `from` is missing it and must be rebuilt or marked partial. Only an operator
  chooses to skip.
- Partitions are **fixed for the life of a store**, chosen generously at creation. Growth is
  moving whole partitions between cells, fenced by the partition's epoch (concern 1); a split
  would divide a partition's feed and invalidate every cursor on it without a fork record, so
  it is not offered.

**Store.** `readStreams(partition, after, limit)`: a head read of names in code-point order
(`compareStreamNames`: UTF-8 byte order, never JavaScript's UTF-16 sort), per partition so it
moves with placement. `FeedRead.prefix`. **Engine.** Validates and passes through. **Test.**
Seam: every stream committed to a partition is listed exactly once, astral names after the
BMP; a listing during a racing commit includes the stream iff `load` would. Clocked
conformance: `trimmed` is reachable. Simulation: a reader that slept past retention is told
`trimmed` and rebuilds — forgets what it projected of the partition and starts from the oldest
retained position — and the retention run requires that path. **Model.** None: a sequential
property; the seam test is the check.

### 11. Evolution

**Invariant.** Every encoded thing the ledger persists or hands out — the chain's format, the
frame, a receipt's digest, a cursor, the store's schema, the partition count, the limits, the
store's identity — carries the version it was made under; a ledger of version _n_ reads every
version it ever wrote; and a change that would move a stream, break a chain or invalidate a
cursor is refused, never silent.

- A store lives for years; engines are deployed weekly; a rollout has two engine versions
  against one store for its duration. A format byte that lives only in the hash preimage
  cannot be verified later; a receipt digest recomputed under a new frame turns a legitimate
  retry into `write-id-reused`; a cursor the store cannot parse is blamed on the caller
  (review 4, found twice). Prior art: Kafka's record-batch magic and two-phase upgrade;
  git's object-format extension with both hashers kept forever; Postgres catalog versions;
  expand/contract migrations.
- **A stream's chain uses one format for its life**, fixed at creation on its head and echoed
  on every entry and receipt; a format change is a continue-as-new. The engine ships a
  registry of every format it has ever known, keyed by number, never deleted, and replays a
  receipt in the receipt's format.
- Formats move forward in two phases: engines that read _n+1_ and write _n_; then the store's
  writing format flips; then write paths for _n_ retire a release later.
- The hard-coded values in the package are four kinds of thing, and each kind has one
  treatment (§What is hard-coded).

**Store.** Declares `formats { reads, writes }`, `storeId`, schema version; refuses to open on
an unknown schema or a different partition count; versions its cursors and keeps the list of
layouts it has retired — a cursor in a retired layout is `CursorStale` from the oldest
retained, one in a layout the store never issued is `invalid-cursor`; coexisting write
functions during a rollout. **Engine.** `Head.format`, `Entry.format`, `Receipt.format`;
`LedgerIncompatible` at `createLedger` for a declared format it lacks, and on reading a stream
whose format it does not read; replay digests computed in the receipt's format. **Test.**
Seam: a new stream's head and receipt carry the store's writing format. Conformance: a store
declaring a format the engine lacks is refused at construction; a head in a format the engine
does not read is `LedgerIncompatible` on `info` and `append`; a cursor from another `storeId`
is refused; a retired-layout cursor is stale, a never-issued one is misuse. **Model.** None.

### 12. Operability

**Invariant.** Every transition the engine makes and every liveness fact a store holds is
observable without reading the data, as typed data the ledger emits and never interprets;
every event that changes what the ledger promises is recorded in the ledger; and the sequencer
that makes the feed readable is part of the store's liveness.

- The failures here are silent by design: a conflict storm looks like business as usual; an
  epoch bump surfaces as scattered conflicts; a dead sequencer looks like a quiet feed;
  retention eating a sleeping consumer looks like nothing at all. None of these had a number
  (review 4, operations B3/B5). Prior art: Node's `diagnostics_channel` (the library
  publishes typed events, instrumentation subscribes), Kafka's JMX surface and
  `__cluster_metadata`, Postgres `pg_stat_*`, the four golden signals.
- **The ledger emits; the adapter interprets.** No logger, no metric names, no span API, no
  tracing dependency: `env.observe(event)` receives one typed event per transition — the kinds
  are the actions of `EngineOverStore.tla` plus admission, abort, backoff, wait, a fatal
  error and the sink's own failure — and each kind carries exactly what the machine knows at
  that transition, by type:
  the call and its elapsed time on every event; stream, partition and writeId on every event
  of an append or redaction; the attempt from `loaded` on; the epoch and head each load saw,
  on `loaded` and on `settled` when its load returned; the caller's opaque `trace`. Spans, counters
  and histograms are the sink's projections. The sink is synchronous, never awaited, and an
  exception in it is swallowed and counted: observability is never a correctness path.
- **Push for transitions, pull for levels.** `ledger.health()` joins the engine's gauges
  (in-flight bytes, lanes, deepest lane) to `store.health()`, whose typed core is the
  contract's own concepts and nothing else: the epoch per partition (concern 1), pending rows,
  lag and the sequencer's last run per partition (concern 3), the reclaim backlog and the last
  sweep (concern 4), the schema (concern 11). A store adds its own gauges — WAL lag, clock
  skew, a skipped sweep — by extending `StoreHealth`; the core does not enumerate them.
  What to page on is the operator's decision and lives in the README, not here.
- Every thrown `LedgerError` carries `stream`, `partition`, `writeId`, `attempts` and `epoch`
  as fields where the engine knows them: all five on a settled append, the stream on a read,
  the partition on a feed read.
- A store records its own history-changing events — epoch moves, restores, format flips,
  redactions — in a `$ledger` stream, verifiable by its own chain; and a verifier (chain per
  stream to its head, receipts recomputable, feed dense and per-stream ordered, pending
  reconciled) ships with every durable store, runs as a paced scrub, and is required green
  before a restored store takes traffic. Not yet: both are specified here and arrive with the
  Postgres store.

**Store.** `health()` as the contract's levels, extended with its own; a heartbeat per sequencer
and a lag objective. **Engine.** `env.observe` with `LedgerEvent` typed per kind;
`ledger.health()`; error fields where known. **Test.** Engine spec: every kind of event is
emitted and reached, each with its payload; a failing sink is counted and never reaches the
caller. `runLaggingConformance`: a stopped sequencer is visible in `health()` as pending rows,
growing lag and a stale `sequencedAt`. **Model.** None; operability is measured.

## Progress

What the ledger promises about liveness, under weak fairness of the store: every `append`
returns within its deadline from admission; every committed entry is eventually sequenced
into its partition's feed; every `wait` returns once a sequenced position exists past a cursor
it watches; without faults every append returns a definite result. These are proven piecemeal
— `EngineOverStore` `Terminates` and `Definite`, `FeedSequencer` `Delivered`, `WaitWake`
`Wakes` — and stated here so "liveness outside" is not read as "nothing".

## Hashing

SHA-256 is the function. The cost that showed up as a 9k appends/s ceiling was not SHA-256;
it was `crypto.subtle.digest`, which is asynchronous by specification and costs a thread hop
and a promise per call. Hardware SHA-256 runs at 1.5–2 GB/s per core, and `node:crypto`
exposes exactly that synchronously (measured 0.9 µs for 1 KB; 105k appends/s per process).

Decision: hashing is **synchronous**, through `env.hash`. The default resolves `node:crypto`;
where it is absent, `createLedger` throws and says to pass `hash`. The package carries no hash
implementation; one known vector checks whichever hasher is supplied. Frames are hashed once
per request and reused across retries; only the chain, which depends on the head, is
recomputed. The hash algorithm is a property of the chain format (concern 11), not a knob.

Non-cryptographic hashes are not a substitute: the fence identity (concern 1) must resist a
client-crafted collision.

## What is hard-coded, and what each kind needs

The constants in the package are four different kinds of thing. The test for which row a
value belongs in: if two deployments differ in it, must a reader be able to tell which one
wrote a given byte? If yes, it is format and is recorded with the data. If it only changes
behaviour, it is tuning.

| Kind                                                 | Examples                                                                                | Treatment                                                                                                                                                                                                                                      |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Format** — bytes whose meaning the data depends on | the chain format byte, the frame layout, the hash algorithm, the cursor layout          | Recorded with the data: `Head.format` fixed at stream creation, echoed on `Entry` and `Receipt`; the store declares `formats { reads, writes }`; the engine keeps a registry of every format ever shipped; `LedgerIncompatible` on a mismatch. |
| **Contract** — the protocol's own shape              | name ≤ 512 bytes, writeId ≤ 255, type grammar, `$` reserved, 32-byte hashes             | Exported named constants from `contract.ts`, documented as "only ever widen": stores persist names, so widening is compatible and narrowing never is. Changing one is a new contract version.                                                  |
| **Store declaration** — facts about one store        | `limits`, `partitions`, `retention`, `durability`, `storeId`, `formats`, schema version | Persisted by the store, declared on open, checked once at `createLedger`. The floor applies to entry and batch limits; stream limits are the store's with soft ≤ hard.                                                                         |
| **Engine tuning** — behaviour, not meaning           | budget, backoff base and cap, poll interval                                             | `env.budget` with defaults; nothing the engine _does_ is unreachable from outside.                                                                                                                                                             |

## The seam, derived

The `LedgerStore` interface is the concerns made into methods, and nothing else. Optional
members are optional for a store, never for the contract: the engine fills in by polling or
refuses the call.

| Member                                                     | Concern  | Obligation                                                                                                                          |
| ---------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `storeId`, `formats`, `guarantees`, `limits`, `partitions` | 1, 7, 11 | declared once, persisted, validated by the engine                                                                                   |
| `load(stream, writeId?) → { epoch, head, receipt }`        | 1, 3, 4  | the partition's current epoch; linearizable per stream; head and receipt from one read                                              |
| `commit(stream, ifHead, write) → boolean`                  | 1, 2     | one atomic conditional step on `(epoch, next, lastHash)`; `false` wrote nothing                                                     |
| `readStream(stream, from, limit)`                          | 3        | linearizable; head and slice from one read                                                                                          |
| `readPartition(partition, cursor, read)`                   | 3, 10    | monotone, gapless, may lag; `caughtUp` on sequenced positions; `prefix` filter; `trimmed` past retention; `CursorStale` past a fork |
| `readStreams(partition, after, limit)`                     | 10       | every stream of the partition, in name order                                                                                        |
| `behind(cursors)` / `wait?(cursors, signal)`               | 3, 6     | sequenced positions only; arms before it checks; woken from the sequencer                                                           |
| `end(partition)`                                           | 3        | the cursor after the last sequenced position, known for free                                                                        |
| `Write.redact`                                             | 2        | nulls `data` at that position in the same step as the audit entry                                                                   |
| `fence?(partition) → epoch`                                | 1        | moves the partition's epoch on and forks at the feed's end, so a router can freeze it for a copy                                    |
| `health()`                                                 | 12       | the contract's levels: epoch per partition; pending, lag and last sequencing per partition; reclaim backlog and last sweep; schema  |

A store author reads the twelve concerns, implements the methods, and runs three suites: the
seam suite (one test per obligation, calling the store directly; the `Lossy` and `Durable`
capabilities unlock failover, reopen and lost-generation tests), the conformance suite (the
contract, through the engine, with the suite's clock, retention and limits), and the
simulation (the engine over their store with seeded faults, a deterministic schedule, failover
where the store can, and a reader that holds cursors through it and rebuilds past a trim).
The fifth review had an outside engineer write a SQLite store from this page, the README and
the types alone: 161 of 162 tests passed on the first run, and the one failure was a
contradiction between the README and the suite, since removed.

## The engine, derived

The engine is one state machine per append, run inside a per-stream lane. `machine.ts` is the
machine: `step(rules, state, input)` is total and pure and answers with the next state, one
effect and what it says; `engine.ts` `run` is the interpreter that performs the effect against
the store and the clock and feeds the answer back as the next input:

```
in load     loaded, decided to a result ─────▶ done   return
            loaded, decided to a commit ─────▶ commit effect commit
            loaded, misuse revealed ─────────▶ done   raise
            loadFailed ──────────────────────▶ load   effect again
            deadline, a commit unresolved ───▶ settle effect load
            deadline, nothing unresolved ────▶ done   fail unavailable
in commit   replied true ────────────────────▶ done   return
            replied false / refused / unknown ▶ load   effect again (unresolved kept or set)
in settle   loaded with a receipt ───────────▶ done   return (replay) or raise
            loaded, world moved ─────────────▶ done   fail unavailable
            loaded, same world / loadFailed ─▶ done   fail ambiguous

inputs   loaded(epoch, head, receipt) | loadFailed | replied(applied) | refused | unknown | deadline
effects  load | again(backoff) | commit(planned) | return(result) | fail(outcome) | raise(error)
```

- `ownAppend` validates and copies the request; `admit` is synchronous, admits against the
  budget, starts the deadline and takes the lane slot (7, 8); `frame` hashes the request once
  (5, §Hashing). All three precede the machine.
- `load` is one read returning epoch, head and receipt, verified at the seam before it becomes
  the `loaded` input (1, 3, 7).
- The decision is a pure function of `(request, loaded, unresolved)` in the contract's order
  (replay first, then sealed, archived, conflict, too-large, write) and produces a result or
  a planned commit carrying the epoch (1, 4); it is the one rule the machine is given.
- `commit` is performed; `true` is final; `false` or an unknown outcome marks the planned head
  unresolved and the machine asks for `again`: the interpreter consults the clock, backs off
  when asked (a fenced `false` does not wait), and loads — or answers `deadline` (1, 5).
- `deadline` with a commit unresolved goes to `settle`: one more load; a receipt means `ok`; a
  moved head or changed epoch with no receipt means `unavailable`; otherwise `ambiguous`. With
  nothing unresolved it is `unavailable` at once (1, 3, 8).
- Fatal store errors never enter the machine: the interpreter tags and throws them (7).

Every transition is said on `env.observe`, every state and action the model can see is one in
`EngineOverStore.tla` under the same name, and the code's recorded runs are checked against
the model by TLC (`EngineTrace.tla`); the correspondence table in `specs/README.md` lists them
side by side and names the ones the model leaves out (backoff, abort, wait).

## What is not in the core

These are real and they are not concerns of the ledger; they belong to a store, a layer above,
or an operations runbook, and keeping them out is the point of having a core:

- **Postgres operations**: xid consumption, HOT pruning under long snapshots, `feed_pending`
  autovacuum, NOTIFY queue limits, position-partitioned feed tables. The Postgres store's
  guide and runbook.
- **Backend limits**: DynamoDB's 400 KB item and 100-action transaction, FoundationDB's 100 KB
  value. A store chunks; the entry and batch floor stays portable.
- **Time.** The ledger has no logical clock and promises nothing of `storedAt` beyond "the
  store's clock at commit". Time a replay depends on is recorded in `data` by whoever
  observed it. Cells have different clocks, which is one more reason `storedAt` is not an
  order.
- **Principals and provenance.** The ledger authenticates nothing. `meta` is the chain-bound
  provenance envelope — in the frame, never redacted, never interpreted; the convention
  (actor, token subject, request id) is the layer's. One store is one trust domain: the feed
  is partition-wide and `category` is a filter, not authorization. Prior art: Kafka ACLs are
  on topics, not partitions, for this reason.
- **Erasure.** Erasure is in the core's vocabulary — `data: null`, the frame over digests, and
  `redact` in the contract — so nobody adds a `DELETE`. Redaction is not erasure: backups, WAL
  archives and projections still hold the bytes; erasure is crypto-shredding per subject, and
  `dataHash` over low-entropy plaintext is reversible by brute force, so hash ciphertext. The
  key management that makes erasure real is not here.
- **Multi-stream snapshots and two-stream atomicity.** Not promised. A decider over two
  streams fences on the one it writes and records what it read of the other in `meta`; the
  runtime's inbox/history split removes every need for a two-stream commit. A same-partition
  conditional append on two heads is a known hatch that could be added as an optional field
  on `commit`; it is not designed in.
- **Pipelines and streams**: a `Writable` that respects `highWaterMark`, consumer groups,
  dead-lettering. Built on `append` and `wait` with the budget from concern 8.
- **Coalescing** queued appends into one commit. A throughput optimisation for one hot stream,
  measured against a real store before it is built; `Write` carries one receipt until then.
- **Placement and partition handoff.** The fence is concern 1 at a larger scale: `fence?` on
  the partition's epoch, feed positions copied verbatim, the router composing
  `routingGeneration · 2^32 + cellEpoch`. Modelled before it is built.
- **Querying by content, schemas, leases, timers.** Named in the README and unchanged.

## How this page is used

- A pull request that changes `contract.ts`, `store.ts` or `engine.ts` names the concern it
  serves in its description, or changes this page first.
- The seam suite is organised by concern; the conformance suite by the contract's sections,
  which is the right axis for a contract; the simulation by fault. Each test's name says what
  it holds.
- `specs/README.md` carries the correspondence table between the engine's transitions and
  the model's actions, and the observe events are the same list.
- The store-author guide in `README.md` is the table in §The seam, expanded, and cites the
  concern beside each obligation.
- Every Test and Model clause above names something that exists in the tree. When it does
  not yet, the clause says so, and `specs/check.sh` fails on a model or control named here that
  the directory does not hold.
