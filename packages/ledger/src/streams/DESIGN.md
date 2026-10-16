# Streams: typed events, folds, deciders, snapshots

A layer over the public `Ledger` that gives a stream a meaning. The kernel knows bytes at
positions under a fence. This layer knows that a stream is a sequence of typed events, that a
state is a fold over them, that a command is decided against that state and appended under the
fence the fold was read at, and that a snapshot is a fold result with a proof of where it
stands. It adds no store obligation and no contract rule; everything here is `read`, `info`,
`readAll`, `wait`, `append` and the chain the kernel already exposes. It ships as
`@agentick/ledger/streams`, imports only `@agentick/ledger`'s public types, and the kernel
does not know it exists.

Status: built, with the tests named under "Verified by". Two kernel additions came with it: `SNAPSHOT` (`$snapshot`) is the one reserved type a caller may write, first under `archivePrior`; `info(stream, writeId)` answers whether that writeId landed.

## The thing, stripped of our vocabulary

1. **A codec with a schema registry.** A stream type binds a name pattern to a set of event
   names, each with a version and a schema. `type` on the entry is `name.vN`; `data` is the
   encoding. The kernel's `type` field, its reserved `$` prefix and its frame over `dataHash`
   and `metaHash` already carry this.
2. **A catamorphism.** A fold is `(S, E) → S` with an initial `S`, pure and synchronous. The
   state of a stream is the fold of its retained entries from the anchor. Nothing else.
3. **A state machine step.** A decider is `(S, C) → E[] | refusal`, pure and synchronous. The
   one impure operation is `run`: read, fold, decide, append under the fence, and on
   `conflict` read again. This is the Elm `update(model, msg) → [model, cmd]` with the ledger
   as the single place the result is made durable, and it is exactly the machine
   `specs/StepOnLog.tla` already checks: every commit a fenced append at the length the host
   last read, any host may drive at any moment, a write may land and lose its reply.
4. **A memoised fold with a position proof.** A snapshot is `S` at position `upTo`, keyed by
   the fold's name and version, the stream, `upTo`, and the chain hash at `upTo − 1`. The
   hash is what makes it checkable against the stream rather than trusted.

Prior art: the Decider pattern (Chassaing), Marten and EventStoreDB folds and inline
projections, Akka Persistence snapshots keyed by sequence number, Kafka Streams materialised
views, Avro and Protobuf schema evolution with a registry, Elm's `update`. What we take from
each is named where it is used; what we refuse is in "Not here".

Decisions already made that shape this layer, with where they were made: the fence is
`(next, lastHash)` and `conflict` is a result, not an error (DESIGN.md concern 1); `writeId`
is the caller's idempotency key and a receipt lives as long as the entries (concern 4);
`archivePrior` requires a fence and the first entry of the batch is the snapshot (concern 2);
`$` types belong to the package (contract `RESERVED_PREFIX`); the chain hash at a position is
readable as `entry.hash` and verified by `read` (concern 3); redaction nulls `data` and keeps
the frame, so a fold must tolerate `data: null` (concern 2); events are emitted, never
interpreted (concern 12).

Words that are derived and stored nowhere: aggregate (a stream with a decider bound), read
model (a fold applied along the feed), saga (a decider whose events are commands for other
streams, which lives above this layer), replay (a fold from the anchor with no snapshot).

## The pieces

### Stream types

```ts
const Order = events("order/*", {
  placed: { v: 1, schema: Placed },
  paid: { v: 1, schema: Paid },
  shipped: { v: 1, schema: Shipped },
});
type OrderEvent = Event<typeof Order>; // { type: "placed", v: 1, data: Placed } | …
```

- `schema` is any object with `parse(unknown): T` and, optionally, `encode(T): Uint8Array`
  and `decode(Uint8Array): unknown`; the default codec is UTF-8 JSON. The layer owns no
  schema library.
- The entry's `type` is `"placed.v1"`. Decoding dispatches on `type` alone, so a reader needs
  nothing but the bytes and the stream type.
- An entry whose `type` the stream type does not know — written by a newer writer, or a
  `$`-typed entry of the kernel's own — decodes to `{ type, v: null, data: null, raw }` with
  `unknown: true`. It is never thrown. A fold receives it and decides; the default is to
  ignore it, and a fold that starts handling it bumps its `version`. A known `type` whose
  data fails its schema is a decode error thrown from `load`, with stream and position. A
  redacted entry decodes to the known type with `data: null` and `redacted: true`.
- A schema may carry its past: `paid: { v: 2, schema, upcast: { 1: (old) => new } }`. Decoding
  a `paid.v1` entry runs the upcaster, so every fold sees the current shape only.
- `meta` is passed through untouched as `Uint8Array | null`. Provenance conventions are the
  caller's (DESIGN.md "Principals and provenance").

### Folds

```ts
const orderState = fold(Order, {
  name: "order-state",
  version: 1,
  init: () => ({ status: "new", lines: [] }),
  apply: (s, e) => { … },
});
```

- `apply` is synchronous and must be pure: a fold is the definition of the stream's meaning,
  and "same entries, same state" is what makes a snapshot a fact. There is no async variant.
  Anything that needs the world goes into a command before, or a reaction after.
- `version` is part of every snapshot key. Changing `apply` without bumping it is the one
  mistake this layer cannot catch; the test suite's property check (below) catches the
  symptom on the fixtures.
- A fold over `n` entries is a tight loop. No await per entry, no allocation the fold does not
  make itself.

### Deciders

```ts
const order = decider(orderState, {
  pay: (s, cmd: { amount: number }) =>
    s.status === "new" ? [{ type: "paid", data: { amount: cmd.amount } }] : refuse("already paid"),
  ship: (s, cmd: { carrier: string }) => …,
});
```

- Each command handler is `(S, C) → E[] | Refusal`, synchronous and pure. An event is a
  literal, `{ type: "paid", data }`, checked against the stream type: a wrong name or wrong
  data is a compile error. `Order.paid(data)` builds the same literal outside a declaration.
  An empty array is a valid decision: nothing to record. `refuse(reason, detail?)` is a value,
  not a throw.
- A decider reads one stream: its own. A decision that needs another stream's state takes it
  as part of the command, and the caller records what it read in `meta` if it matters
  (DESIGN.md "Multi-stream snapshots"). Sagas are above this layer.
- Deciders have no state of their own and no access to the ledger. That is what makes every
  branch unit-testable with no store.

### Running

```ts
const orders = bind(ledger, order, { snapshots?, budget?, meta?, observe? });
const result = await orders.run("order/o-17", "pay", { amount: 120 }, { writeId, meta?, seal? });
// or, by id: const orders = use(ledger, Order); orders.run("o-17", …)
```

`run` is the one loop, and the binding queues runs per stream so two runs on one stream in one
process never conflict with each other:

1. `load(stream)`: snapshot if any and valid, then `read` from `upTo` (or the anchor) to the
   head, folding as it goes. The read's `next` and `lastHash` are the fence.
2. `decide(state, command)`. A refusal returns `{ kind: "refused", reason, state, next }` and
   appends nothing.
3. `append(stream, { expect: { next, lastHash }, entries, writeId, seal })`.
4. On `ok`: return `{ kind: "ok", state, next, lastHash, replayed }`, where `state` is the
   state just after this command's events — the head for a fresh append, the state at the
   landing's `last + 1` for a replay. On `conflict`: another writer landed since the read;
   read from the old `next`, fold the new entries in, and go to 2, up to `budget.attempts`
   (default 8), then `{ kind: "contended", attempts, state, next, lastHash }`.
5. `sealed`, `archived`, `too-large` and every thrown kernel error pass through unchanged.
   The layer adds no error class.

What `run` does not do: retry on `LedgerUnavailable` or `LedgerAmbiguous` (the kernel already
spent its budget; the caller decides), invent a `writeId` (only the caller knows what "the
same payment" is), or hold anything between calls.

`replayed: true` from the kernel means an earlier call with this `writeId` landed; `run`
returns `ok` with the state folded to that landing's `next`, so a retried command sees the
same answer. It does not re-run the decider.

### Snapshots

A snapshot is `{ fold, version, stream, upTo, hashAt, state }` where `hashAt` is the chain
hash of the entry at `upTo − 1` (or `genesis()` at 0). Before a snapshot is used, `run`
checks it: `info(stream)` for the head, then `read(stream, upTo − 1, 1)` and compare
`entries[0].hash` to `hashAt`. A mismatch — a failover rolled the stream back, a different
fold version, a store that lies — discards the snapshot and folds from the anchor. The check
costs one page read and is never skipped.

Two stores, both behind one interface:

```ts
interface SnapshotStore<S> {
  get(key: SnapshotKey): Promise<Snapshot<S> | null>;
  put(snapshot: Snapshot<S>): Promise<void>;
}
```

- `inStream({ every, folds? })`: after `every` entries since the last snapshot, `run`'s next
  append carries `archivePrior: true` with a `$snapshot.v1` entry first, `data` = a map of
  `fold@version → encoded state` for every fold listed (default: the binding's). The kernel
  makes the prefix archived and the snapshot the new anchor, so the position proof is the
  chain itself and `read` verifies it. A fold's `init` is then its decoded state; a fold not
  in the map can no longer be rebuilt from this stream, since its prefix is reclaimed after
  retention. This is the only `$` type this layer writes, and the one irreversible choice in
  the layer; nothing snapshots unless asked.
- `cached(store)`: any key-value store the caller provides; verified by the hash check above
  on every use. Nothing durable is promised by the layer; a lost cache costs a replay.

The key is the whole tuple, so a fold version bump invalidates nothing silently: the old
snapshots are simply never asked for.

### Reading

```ts
for await (const item of orders.follow({ from: checkpoint, signal })) { … } // every partition, or { partition }
for await (const item of orders.tail("order/o-17", { from })) { … }
const readable: ReadableStream<{ entry: Entry; checkpoint: Checkpoint | null }> = feedReadable(ledger, { signal });
```

- `follow` pages `readAll` over every partition (or the one given) and `wait`s on all of them
  when caught up. `checkpoint` is a JSON-friendly map of partition to cursor, set on the last
  item of each page and `null` before it: a reader that saves it after every item can never
  skip the rest of a page, so a resumed reader sees everything at least once. A `trimmed` page
  is yielded as an item `{ kind: "trimmed", partition, from }` and the iteration continues from
  there; the consumer rebuilds the streams it cares about from the streams themselves, as the
  simulation's reader does.
  `tail` yields `{ kind: "archived", lowWater }` and continues from the anchor. Nothing in a
  reader throws for a condition the kernel promised.
- `project(fold)` over `follow` yields `{ stream, state, cursor }` as streams change: a read
  model with no second implementation.
- `feedReadable` is the WHATWG adapter: pull → one `readAll` page, `wait` when caught up,
  `signal` closes. Backpressure is the kernel's paging. It is generic over entries and could
  live in the kernel; it lives here because the kernel stays pull-based.

## Not here

- No scheduler, no timers, no retries beyond the kernel's: `run` is one durable step.
- No multi-stream deciders, no two-stream atomicity (DESIGN.md).
- No schema library, no migration framework: `v` on the type and `unknown` events are the
  whole evolution story. Upcasting old versions is a fold's business.
- No consumer groups, no dead-lettering, no delivery guarantees beyond the feed's.
- No binding on `createLedger`. The earlier note floated a default decider there; the kernel
  does not know deciders and should not learn.

## Decisions

Each with the reason that decides it.

1. **A decider reads one stream.** The fence is per stream, so a decision over two states has
   no consistent fence to land under. Other facts arrive in the command; `witness({ stream, next, lastHash })` encodes what was read into `meta`, so the trail says it. Sagas are above.
2. **A refusal is a result, not an append.** It had no effect, so it is not history and needs
   no idempotency; a retry re-decides against the current state.
3. **An unknown `type` decodes to `unknown: true` and never throws; a known `type` whose data
   fails its schema throws from `load`,** naming stream and position. The first is a newer
   writer and the fold decides; the second is a writer bug or a schema disagreement, and
   skipping it silently would corrupt state.
4. **A replay never re-runs the decider, and `result.state` is always the state just after
   this command's events.** For a fresh append that is the head; for a replay it is the state
   at the landing's `last + 1`, so a retried command gets the answer it would have had.
5. **Snapshot cadence lives on the binding, not the fold.**
6. **`contended` carries the last state folded, with its `next` and `lastHash`.** Enough to
   show, enough to resume by hand; it is not what was committed.
7. **`writeId` is required and never derived.** Only the caller knows what "the same payment"
   is; an id derived from content would merge two real payments. The options argument of
   `run` is not optional, so the type says so.
8. **The binding keeps a lane per stream.** Optimistic across hosts, pessimistic inside a
   process: concurrent runs on one stream in one process queue instead of burning conflict
   rounds against each other. The kernel's lane does the same for appends; this one is a
   level up and bounded the same way.
9. **Upcasters live on the schema.** `paid: { v: 2, schema, upcast: { 1: (old) => new } }`:
   every fold sees only the current shape, and evolution is declared where the schema is.
10. **No snapshot by default; `inStream` is the irreversible choice.** It archives the prefix,
    and after retention the stream's early history is reclaimed. A binding opts in knowing
    what it gives up.
11. **An in-stream snapshot carries every fold the binding knows.** Archiving for one fold
    destroys the others' history, so the `$snapshot.v1` entry holds a map of
    `fold@version → state` for the folds listed on the binding (`inStream({ every, folds })`,
    defaulting to the binding's), and a fold not in it can no longer be rebuilt from that
    stream.
12. **`tail`, `follow` and `project` yield `archived` and `trimmed` as items, never as
    errors.** A reader resumes from the anchor or rebuilds; nothing mid-pipe throws for a
    condition the kernel promised.
13. **The binding has its own small typed `observe`:** `ran`, `refused`, `contended`,
    `snapshotUsed`, `snapshotRejected`, each with stream, command and attempts. Emission, not
    interpretation, as in the kernel, and not routed through the kernel's sink, whose kinds
    are the model's actions.
14. **`createLedger()` with no store is the memory store.** `guarantees.durability: "memory"`
    keeps it from shipping unnoticed. The other kernel additions this layer needed: the
    `SNAPSHOT` type as the one reserved type a caller may write, first under `archivePrior`
    (the kernel refuses every other `$` type), and `info(stream, writeId)` returning `landed`,
    so a retried command is answered from the receipt before the decider runs (decision 4).
15. **The state type is pinned, not inferred, when it carries literal unions.** TypeScript
    checks `apply`'s returns while still inferring the state from `state()` in the same call,
    and widens `"paid"` to `string`; `model<S>()(name, spec)` and `fold<S>()(events, spec)`
    fix `S` first. `model(name, spec)` still infers for states without unions.
16. **Checkpoints are page-final.** The feed hands out one cursor per page, so a per-item
    cursor would let a reader that saved it mid-page skip the rest on resume. `checkpoint` is
    `null` until the page's last item, and a map over every followed partition.
17. **Reactions are not in the first cut.** `follow` with a checkpointed cursor is
    at-least-once; exactly-once effects are the `StepOnLog` discipline on a stream of their
    own. The shape is known; it is built when something needs it.

## The API, by rung

Each rung is the one below with defaults filled in, and every object on a rung exposes the
rung beneath it: `orders.ledger`, `Order.events`, `Order.fold`, `Order.decider`.

- **Rung 0.** `model(name, { events, state, apply, commands })` is events, fold and decider in
  one declaration keyed by name, so adding an event or a command is adding a key and the
  compiler lists what is unhandled; `ledger.use(Order)` binds it; `run(id, command, payload,
{ writeId })`, `load(id)`, `project()`. Ids are opaque; the stream is `name/id`.
- **Rung 1.** Options on the binding and the call: `snapshots`, `meta`, `budget`, `observe`;
  `seal`, `witness`; `follow(partition, cursor)` with checkpointable cursors.
- **Rung 2.** The pieces: `events()`, `fold()`, `decider()`, `bind()`, `project()`, `tail()`,
  for two folds over one stream, a decider shared across stream families, a custom codec.
- **Rung 3.** The kernel through `.ledger`: `append` under a hand-made fence, `read`,
  `readAll`, `wait`, `redact`, `health`.
- **Rung 4.** The environment and the store: `createLedger(store, env)`, the seam, the suites.

## Verified by, when built

- **Unit.** Every decider branch and fold with no store. `machine.spec.ts`'s table shape.
- **Property.** On generated event sequences: `fold(snapshot at k, entries k..n)` equals
  `fold(init, entries 0..n)` for every `k`; a fold version bump never reads an old snapshot;
  a tampered `hashAt` is discarded; an unknown type never throws.
- **Conformance.** `run` over the memory store with a rival writer: `conflict` is absorbed,
  `contended` after the budget, a replayed `writeId` returns the landing, `inStream` snapshots
  survive `archivePrior` and fold from the anchor, `follow` resumes from a checkpointed cursor
  and across a `trimmed` page.
- **Model.** `specs/StepOnLog.tla` is the run loop's model: `EffectAtMostOnce`, `NeverSkipped`,
  with the no-fence and lossy controls. The correspondence table in `specs/README.md` gains a
  `streams` column when the code exists, and a recorded run of `run` over scripted stores
  joins `EngineTraces.tla`'s discipline if the loop grows a state of its own.
- **Simulation.** A decider-driven writer joins `simulate.ts`'s clients, so folds and
  snapshots run under the same faults as appends.
