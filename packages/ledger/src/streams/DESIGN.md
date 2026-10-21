# Streams: typed events, folds, deciders, snapshots

A layer over the public `Ledger` that gives a stream a meaning. The kernel knows bytes at
positions under a fence. This layer knows that a stream is a sequence of typed events, that a
state is a fold over them, that a command is decided against that state and appended under the
fence the fold was read at, and that a snapshot is a fold result with a proof of where it
stands. It adds no store obligation and no contract rule; everything here is `read`, `info`,
`readAll`, `wait`, `append` and the chain the kernel already exposes. It ships as
`@agentick/ledger/streams`, imports only `@agentick/ledger`'s public types, and the kernel
does not know it exists.

Status: built; "Verified by" names the tests. Three kernel additions came with it:
`createLedger()` with no store is the memory store; `SNAPSHOT` (`$snapshot`) is the one
reserved type a caller may write, first under `archivePrior`; `info(stream, writeId)` answers
whether that writeId landed. Review 7 (three reviewers, after the first commit) changed the
replay rule, the reader contracts and several types; its decisions are numbered 18 onwards.

## The thing, stripped of our vocabulary

1. **A codec with a schema registry.** A stream type binds a name pattern to a set of event
   names, each with a version and a schema. `type` on the entry is `name.vN`; `data` is the
   encoding. The kernel's `type` field, its reserved `$` prefix and its frame over `dataHash`
   and `metaHash` already carry this.
2. **A catamorphism.** A fold is `(S, E) → S` with an initial `S`, pure and synchronous. The
   state of a stream is the fold of its retained events from the anchor. Nothing else.
3. **A state machine step.** A decider is `(S, C) → E[] | refusal`, pure and synchronous. The
   one impure operation is `run`: read, fold, decide, append under the fence, and on
   `conflict` read again. This is the Elm `update(model, msg) → [model, cmd]` with the ledger
   as the single place the result is made durable, and it is exactly the machine
   `specs/StepOnLog.tla` already checks: every commit a fenced append at the length the host
   last read, any host may drive at any moment, a write may land and lose its reply.
4. **A memoised fold with a position proof.** A snapshot is `S` at position `upTo`, keyed by
   the fold's name and version, the stream, `upTo`, and the chain hash at `upTo − 1`. The
   hash proves the position; the state is believed.

Prior art: the Decider pattern (Chassaing), Marten and EventStoreDB folds and inline
projections, Akka Persistence snapshots keyed by sequence number, Kafka Streams materialised
views, Avro and Protobuf schema evolution with a registry, Elm's `update`, the DDD aggregate
repository.

Decisions already made that shape this layer, with where they were made: the fence is
`(next, lastHash)` and `conflict` is a result, not an error (DESIGN.md concern 1); `writeId`
is the caller's idempotency key and a receipt lives as long as the entries (concern 4);
`archivePrior` requires a fence and the first entry of the batch is the snapshot (concern 2);
`$` types belong to the kernel (contract `RESERVED_PREFIX`), with `SNAPSHOT` the one a caller
may write; the chain hash at a position is readable as `entry.hash` and verified by `read`
(concern 3); redaction nulls `data` and keeps the frame, so a fold must tolerate `data: null`
(concern 2); events are emitted, never interpreted (concern 12).

Words that are derived and stored nowhere: aggregate (a stream with a decider bound), read
model (a fold applied along the feed), saga (a decider whose events are commands for other
streams, which lives above this layer), replay (a fold from the anchor with no snapshot).

## The pieces

### Stream types

```ts
const Order = events("order/*", {
  placed: { v: 1, schema: Placed },
  paid: { v: 2, schema: Paid, upcast: { 1: (old) => ({ ...old, currency: "USD" }) } },
  shipped: { v: 1, schema: Shipped },
});
type OrderEvent = Event<typeof Order>;
```

- `schema` is any object with `parse(unknown): T`; the default codec is UTF-8 JSON and the
  layer owns no schema library. `v` is a positive integer; `upcast[n]` takes version `n` to
  `n + 1`, so a fold sees the current shape only.
- The entry's `type` is `"placed.v1"`. Decoding dispatches on `type` alone, so a reader needs
  nothing but the bytes and the stream type. Own properties only: `constructor.v1` is unknown.
- A `type` the stream type does not know — a newer writer's, a version newer than declared, a
  malformed version — decodes to `{ type, data: null, unknown: true }`, never thrown; a fold
  receives it and decides, and the default is to ignore it. A known type whose data fails its
  schema, or an older version with no upcaster, throws `DecodeError` naming stream and
  position: a writer bug, never skipped. A redacted entry decodes to the known type with
  `data: null` and `redacted: true`.
- The ledger's own entries (`$seal`, `$redact`, `$snapshot`) are not events: every reader
  skips them (decision 18).
- `meta` is passed through untouched as `Uint8Array | null`. Provenance conventions are the
  caller's (DESIGN.md "Principals and provenance").
- The constructors `Order.paid(data)` build proposals outside a declaration. Inside one,
  handlers return literals.

### Folds

```ts
const orderState = fold<OrderState>()(Order, {
  name: "order-state",
  version: 1,
  init: () => ({ status: "new", lines: [] }),
  apply: (s, e) => { … },
});
```

- `apply` is synchronous and pure: a fold is the definition of the stream's meaning, and
  "same entries, same state" is what makes a snapshot a fact. There is no async variant.
  Anything that needs the world goes into a command before, or a reaction after.
- The state is plain data, never mutated, and a codec must round-trip it for an in-stream
  snapshot to be written (decision 20).
- `version` is part of every snapshot key. Changing `apply` without bumping it is the one
  mistake this layer cannot catch.
- `fold<S>()(events, spec)` pins the state type; `fold(events, spec)` infers it (decision 16).

### Deciders

```ts
const order = decider(orderState, {
  pay: (s, cmd: { amount: number }) =>
    s.status === "new" ? [{ type: "paid", data: { amount: cmd.amount } }] : refuse("already paid"),
  ship: (s, cmd: { carrier: string }) => …,
});
```

- Each command handler is `(S, C) → E[] | Refusal`, synchronous and pure. An event is a
  literal, `{ type: "paid", data }`, and `Proposal<D>` pairs each name with that name's data,
  so a wrong name or that name's wrong data is a compile error (an extra key is not: that is
  assignability, not freshness). An empty array is a valid decision: nothing is recorded and
  the writeId is not consumed. `refuse(reason, detail?)` is a value, not a throw.
- A decider reads one stream: its own. A decision that needs another stream's state takes it
  as part of the command, and `witness(reads)` records what was read in `meta`.
- Deciders have no state of their own and no access to the ledger. That is what makes every
  branch unit-testable with no store.

### Running

```ts
const orders = bind(ledger, order, { snapshots?, budget?, meta?, observe? });
const result = await orders.run("order/o-17", "pay", { amount: 120 }, { writeId, meta?, seal? });
// or, by id: const orders = use(ledger, Order); orders.run("o-17", …)
```

`run` is the one loop. Runs on one stream queue behind each other within the process, across
every binding of the same ledger (decision 8):

1. `load(stream, { writeId })`: one `info` that also asks whether this writeId landed; a
   snapshot if any and valid; then `read` from the anchor or the snapshot to the head, folding
   as it goes. The read's `next` and `lastHash` are the fence.
2. If the writeId landed, return `ok` with `replayed: true`, `landed: { first, last }` and the
   head state. The decider does not run (decision 4).
3. `decide(state, command)`. A refusal returns `{ kind: "refused", reason, state, next }` and
   appends nothing.
4. Encode the proposals, and decode them again the way a reader will: the writer folds what
   readers see (decision 19). A schema that cannot read what it wrote fails here, before
   anything is appended.
5. `append(stream, { expect: { next, lastHash }, entries, writeId, seal, archivePrior })`.
6. On `ok`: fold the decoded events into the state and return `{ kind: "ok", state, next,
lastHash, replayed: false, nearLimit }`. On `conflict` or `archived` (another writer, or an
   archive, since the read): load again from step 1, up to `budget.attempts` (default 8), then
   `{ kind: "contended", attempts, state, next, lastHash }`. On the kernel's
   `write-id-reused`: a landing under this writeId whose entries are these events is this
   command's landing, and is returned as a replay (decision 21); otherwise the error stands.
7. `sealed` and `too-large`, and every thrown kernel error, pass through unchanged. The layer
   adds two error classes of its own: `DecodeError` and `SnapshotError`.

What `run` does not do: retry on `LedgerUnavailable` or `LedgerAmbiguous` (the kernel already
spent its budget; the caller decides, with the same writeId), invent a `writeId`, or hold
anything between calls.

### Snapshots

A snapshot is `{ fold, version, stream, upTo, hashAt, state }` where `hashAt` is the chain
hash of the entry at `upTo − 1` (or `genesis()` at 0). Before a cached snapshot is used, `load`
checks it against the stream: at the anchor, `anchor`; inside, `read(stream, upTo − 1, 1)`
and compare the entry's `hash`. A mismatch — a failover rolled the stream back, a store that
kept the wrong position — discards it and folds from the anchor. The check costs one page read
and is never skipped. It proves the position, not the state: a store that keeps a wrong `state`
under the right `hashAt` is believed.

Two stores, both behind one interface:

```ts
interface SnapshotStore<S> {
  get(key: SnapshotKey): Promise<Snapshot<S> | null>;
  put(snapshot: Snapshot<S>): Promise<void>;
}
```

- `inStream({ every, folds? })`: once `every` events have landed since the anchor, `run`'s
  next append carries `archivePrior: true` with a `$snapshot` entry first, `data` = `{ v: 1,
folds: { "name@version": state } }` for every fold listed (default: the binding's), keys
  sorted, each state checked to round-trip through the codec before anything is archived. The
  kernel makes the prefix archived and the snapshot the new anchor, so the position proof is
  the chain itself. A fold's `init` is then its decoded state; a fold not in the map can no
  longer be rebuilt from this stream, and `load` says so. This is the one irreversible choice
  in the layer; nothing snapshots unless asked.
- `cached(store, { every })`: any key-value store the caller provides; one `put` each time the
  stream's length crosses a multiple of `every`; verified by the hash check above on every
  use. Nothing durable is promised; a lost cache costs a replay. A failing `put` is observed
  (`snapshotFailed`) and never fails the run that landed.

The key is the whole tuple, so a fold version bump invalidates nothing silently: the old
snapshots are simply never asked for.

### Reading

```ts
for await (const item of orders.follow({ from: checkpoint, signal })) { … } // every partition, or { partition }
for await (const item of orders.history("order/o-17", { from })) { … }
const readable = feedReadable(ledger, { signal });
```

- `follow` pages `readAll` over every partition (or the one given) and `wait`s on all of them
  when caught up. `checkpoint` is a JSON-friendly map of partition to cursor, set on the last
  item of each page and `null` before it: a reader that saves it after every item can never
  skip the rest of a page, so a resumed reader sees everything at least once (decision 17).
- A feed that moved under the reader is an item, never an exception: `trimmed` past retention
  and `stale` after a lossy failover both carry the partition and the cursor the reader
  continues from (decision 12). The consumer rebuilds the streams it cares about from the
  streams themselves, as the simulation's reader does.
- `project(fold)` is a read model with no second implementation: on first sight of a stream
  it loads the stream's head state, then folds in feed events past it, and yields the state
  on each change; after a mark it forgets every stream and rebuilds on sight (decision 22).
- `history(stream)` reads one stream to its head and yields `archived` where its prefix was,
  then continues from the anchor.
- `checkpoints.start()` is the oldest retained position, `checkpoints.now(ledger)` is after
  everything sequenced so far (one `end` per partition, which every store knows for free), and
  `checkpoints.merge` joins several. Any of them is a `from`.
- `feedReadable` is the WHATWG adapter over the same pages: entries with page-final
  checkpoints and the marks; `cancel()` aborts a pending `wait`.

### Views and scopes

```ts
const money = view({
  sources: [Order, Invoice] as const,
  where: (e) => e.event.type !== "placed",       // a pure predicate on one event
  orderBy: (e) => e.event.data.at,               // optional: sorted within each flush
  map: (e) => ({ kind: e.source === Order ? "order" : "invoice", stream: e.stream }),
});
for await (const item of money.in("acme").follow(ledger, { from, signal })) { … }
const acme = use(ledger, Orders, { scope: "acme" }); // streams acme/order/<id>; readers see acme/ only
```

- A **view** is sources, a filter, an order and a map, every one a pure function of one
  event, so what a view yields is a function of the ledger (decision 23). Its sources are
  read with one feed page per partition under their longest common prefix — the store's one
  pushdown — and told apart client-side by which source matches the stream. Sources under one
  scope share one pushdown; sources at the root scan the partition.
- **Order** is honest about what exists. Inside a partition the feed's order holds; across
  partitions and sources there is none unless the events carry a key. With `orderBy`, items
  are sorted by the key within a flush — one round of pages over every partition — and by
  arrival across flushes (decision 24). Without it, arrival order. The checkpoint rides the
  last item of a flush.
- A **scope** is a leading path segment: `Order.in("acme")` matches `acme/order/*`,
  `use(ledger, Orders, { scope: "acme" })` writes `acme/order/<id>` and its readers follow
  `acme/`. A tenant's whole feed slice is one prefix, pushed down in every partition
  (decision 25). Nothing in the kernel changed: a scope is a name.
- There is no query language. Predicates are functions, which promise nothing a store cannot
  keep; prefix and partition remain the only pushdowns, and a store that can filter further
  will declare it as a capability, not parse a language.
- A **materialised view** — a view appended to a stream of its own, with its sources'
  checkpoint carried in each appended entry's `meta` so the fence makes it exactly once — is
  the first worker of the projection engine (decision 15) and is built with it, after the
  Postgres store exists. A materialised view has one stream's write rate, which is the only
  cost of a stable merged order, and only its consumers pay it.

## Not here

- No scheduler, no timers, no retries beyond the kernel's: `run` is one durable step.
- No multi-stream deciders, no two-stream atomicity (DESIGN.md).
- No schema library, no migration framework: `v` and `upcast` on the schema and `unknown`
  events are the whole evolution story.
- No consumer groups, no dead-lettering, no delivery guarantees beyond the feed's.
- No binding on `createLedger`, no methods on `Ledger`: `bind` and `use` are functions over
  the public interface, and the kernel never learns what a decider is.

## Decisions

Each with the reason that decides it.

1. **A decider reads one stream.** The fence is per stream, so a decision over two states has
   no consistent fence to land under. Other facts arrive in the command; `witness(reads)`
   encodes what was read into `meta`. Sagas are above.
2. **A refusal is a result, not an append.** It had no effect, so it is not history and needs
   no idempotency; a retry re-decides against the current state.
3. **An unknown `type` decodes to `unknown: true` and never throws; a known `type` whose data
   fails its schema throws `DecodeError`** naming stream and position. The first is a newer
   writer and the fold decides; the second is a writer bug, and skipping it silently would
   corrupt state.
4. **A retried command is answered from the receipt, never decided again.** `load` asks the
   head whether the writeId landed, on every attempt; a landing returns `ok` with `replayed:
true`, `landed: { first, last }` and the head state. (Review 7 replaced "the state just
   after the landing": that state is not computable once the landing is archived behind a
   snapshot, and a cached snapshot ahead of it returned the wrong one. The head state is
   always computable and is what a caller continues from.)
5. **Snapshot cadence lives on the binding, not the fold.**
6. **`contended` carries the last state folded, with its `next` and `lastHash`.** Enough to
   show, enough to resume by hand; it is not what was committed.
7. **`writeId` is required and never derived.** Only the caller knows what "the same payment"
   is; an id derived from content would merge two real payments. The options argument of
   `run` is not optional, so the type says so.
8. **One lane per stream per ledger.** Optimistic across hosts, pessimistic inside a process:
   runs on one stream from every binding of a ledger queue instead of burning conflict rounds
   against each other.
9. **Upcasters live on the schema.** `paid: { v: 2, schema, upcast: { 1: (old) => new } }`:
   every fold sees only the current shape, and evolution is declared where the schema is.
10. **No snapshot by default; `inStream` is the irreversible choice.** It archives the prefix,
    and after retention the stream's early history is reclaimed. A binding opts in knowing
    what it gives up.
11. **An in-stream snapshot carries every fold the binding knows.** Archiving for one fold
    destroys the others' history, so the `$snapshot` entry holds a map of `fold@version →
state` for the folds listed on the binding, and a fold not in it can no longer be rebuilt
    from that stream.
12. **Readers yield marks, never errors, for what the kernel promised:** `archived` on a
    stream, `trimmed` and `stale` on the feed. A reader resumes from the cursor the mark
    carries.
13. **The binding has its own small typed `observe`:** `ran`, `refused`, `contended`,
    `snapshotUsed`, `snapshotRejected`, `snapshotFailed`. Emission, not interpretation, as in
    the kernel; synchronous; an exception in the sink is swallowed, never a correctness path.
14. **`createLedger()` with no store is the memory store.** `guarantees.durability: "memory"`
    keeps it from shipping unnoticed. The other kernel additions this layer needed: the
    `SNAPSHOT` type as the one reserved type a caller may write, first under `archivePrior`,
    and `info(stream, writeId)` returning `landed`.
15. **Reactions are not in the first cut.** `follow` with a checkpointed cursor is
    at-least-once; exactly-once effects are the `StepOnLog` discipline on a stream of their
    own. The shape is known; it is built when something needs it.
16. **The state type is pinned, not inferred, when it carries literal unions.** TypeScript
    checks `apply`'s returns while still inferring the state from `state()` in the same call,
    and widens `"paid"` to `string`; `model<S>()(name, spec)` and `fold<S>()(events, spec)`
    fix `S` first. `model(name, spec)` still infers for states without unions.
17. **Checkpoints are page-final.** The feed hands out one cursor per page, so a per-item
    cursor would let a reader that saved it mid-page skip the rest on resume. `checkpoint` is
    `null` until the page's last item, and a map over every followed partition.
18. **The ledger's own entries are not events.** `$seal`, `$redact` and `$snapshot` are
    skipped by `load`, `history`, `follow` and `project` alike, so a fold counts the same
    events whichever way it meets the stream. (Review 7: `run` had not folded a seal while
    `load` had, and `load` skipped the snapshot while readers folded it as unknown.)
19. **The writer folds what readers decode.** Proposals are encoded, then decoded through the
    stream type before they are appended, and the decoded events are what `run` folds and
    what a cached snapshot stores. A normalising or transforming schema then gives `run` and
    `load` the same state, and a schema that cannot read what it writes fails before the
    append.
20. **A state the codec cannot round-trip is never archived.** `snapshotEntry` checks each
    fold's state against `decode(encode(state))` and throws `SnapshotError` first; the
    history that could rebuild the state is what the snapshot would have destroyed.
21. **The kernel's `write-id-reused` is re-read through the writeId.** The kernel compares the
    retry's fence too, and this layer's fence moves between attempts; a landing under this
    writeId whose entries are these events is this command's landing and is returned as a
    replay. A landing with different events is the error the kernel raised: a writeId reused
    for a different command. A different command under a reused writeId that `load` already
    sees landed is answered as that landing (decision 4): the id is the command's identity,
    and reusing it is the caller's bug, not something this layer can tell apart.
22. **`project` loads a stream's head on first sight.** The feed lags the stream, and a
    stream may have been snapshotted since the page was written, so the state at the feed's
    position may be gone; the head is always there and is at or past the feed. After a mark
    every stream is forgotten and rebuilt on sight. The checkpoint still rides the last item
    of a page, repeated with the same state if nothing changed on it.

23. **A view is pure.** Its `where`, `orderBy` and `map` are functions of one event, like a
    fold's `apply`, so a view, and a stream materialised from it, is reproducible from the
    ledger. The moment a filter can consult the world the derived stream is no longer a
    function of its sources.
24. **A merged order is per flush.** The feed has no order across partitions, and a key can
    only order what has arrived; sorting within a round of pages and by arrival across rounds
    is what a stream processor does with a watermark, and the view says so instead of
    claiming a total order it cannot keep.
25. **A tenant is a leading path segment.** Scopes change names, not the kernel: a scoped
    type is a prefix, a scoped repository writes under it, a tenant's feed slice is one
    pushdown per partition. No per-tenant partitions, no new field on the entry.

## The API, by rung

Each rung is the one below with defaults filled in, and every object on a rung exposes the
rung beneath it: `repo.bound`, `repo.ledger`, `Order.events`, `Order.fold`, `Order.decider`.

- **Rung 0.** `model<S>()(name, { events, state, apply, commands })` is events, fold and
  decider in one declaration keyed by name, so adding an event or a command is adding a key
  and the compiler lists what is unhandled; `use(ledger, Order)` is the repository: `run(id,
command, payload, { writeId })`, `load(id)`, `project()`. Ids are opaque; the stream is
  `name/id`. Command handlers return event literals, so a declaration never refers to itself.
- **Rung 1.** Options on the binding and the call: `snapshots`, `meta`, `budget`, `observe`;
  `seal`, `witness`; `follow({ from, partition?, signal })` with page-final checkpoints.
- **Rung 2.** The pieces: `events()`, `fold()`, `decider()`, `bind()`, `load()`, `project()`,
  `history()`, for two folds over one stream, a decider shared across stream families, a
  custom codec.
- **Rung 3.** The kernel through `.ledger`: `append` under a hand-made fence, `read`,
  `readAll`, `wait`, `redact`, `health`.
- **Rung 4.** The environment and the store: `createLedger(store, env)`, the seam, the suites.

## Verified by

- `events.spec.ts`: encode and decode, upcasters, redacted and unknown, decode errors, pattern
  matching, reserved names.
- `load.spec.ts`: the property that a fold from any snapshot at any position equals the fold
  from scratch over seeded runs; rejected snapshots (hash, ahead); seeding from an in-stream
  snapshot and the refusal of a fold not in it.
- `run.spec.ts`: ok, refused, empty decision, a rival's conflict absorbed and `contended` after
  the budget, replay, seal, the lane, meta precedence, decode errors; in-stream and cached
  snapshots.
- `read.spec.ts`: follow across streams and partitions with page-final checkpoints and
  resume, the trimmed mark, project on first sight and resumed, history with `archived`,
  feedReadable.
- `model.spec.ts`: the one-declaration rung by id; redacted and unknown appliers.
- `view.spec.ts`: scoped types and repositories, a tenant's readers, a view over two sources
  with filter and map, ordered flushes and resume, scoped views and the common prefix, the
  ledger's own entries kept out.
- `review.spec.ts`: one test per finding of review 7: proposal pairing, prototype names and
  versions, normalising and transforming schemas, the same command retried from another host,
  a reused writeId, cached cadence and replay under a cached snapshot, replay behind an
  archive, `load(until)` across page boundaries and the seal, the ledger's own entries, the
  stale mark, feedReadable cancel, the shared lane, taken model names, the round-trip check,
  failing snapshot stores and sinks, archive-during-run, the rung-0 declaration.
- `specs/StepOnLog.tla` is the run loop's model. Not yet: a decider-driven writer in the fault
  simulation, and a recorded run of `run` checked against it.
