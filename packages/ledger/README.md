# @agentick/ledger

**A ledger is a set of streams that only grow, and a fence that decides who grows them.** Every write is an append to one stream, conditional on what the writer believes the stream holds. Exactly one writer wins each position, and a position, once written, holds its entry for as long as the world it was written in lasts. That rule is enough to build durable execution, event sourcing, outboxes, audit trails and checkpoints on, because it puts _safety_ in storage and leaves only _liveness_ — leases, schedulers, wakeups — outside, where a mistake can waste work but never corrupt state.

The package is a contract, an engine, and a seam for storage. `createLedger(store)` turns any `LedgerStore` into a `Ledger`: the store holds data and makes one write atomic and conditional; the engine decides everything else, once, for every store. It has no dependencies and runs wherever a synchronous SHA-256 does. The design rests on twelve concerns stated in [`DESIGN.md`](./DESIGN.md); the models in [`specs/`](./specs) prove they are necessary, and a seam suite, a conformance suite and a deterministic fault simulation check that the code and any store honour them.

> [!NOTE]
> **Status.** The contract, the engine, the in-memory and SQLite stores, the test suites and the typed-stream layer (`@agentick/ledger/streams`: events, folds, deciders, snapshots, projections) ship today. The Postgres store is next. See [Roadmap & known gaps](#roadmap--known-gaps).

## Install

```bash
npm install @agentick/ledger
```

Subpaths: `.` (the contract, `createLedger`, `memory()`, partitioning, the hash chain), `/sqlite` (the SQLite store, on `node:sqlite`: Node 22.13 or later), `/streams` (typed events, folds, deciders, snapshots, readers) and `/testing` (the suites, which import `vitest`).

## Quick start

```ts
import { createLedger, memory } from "@agentick/ledger";

await using ledger = createLedger(memory());
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const result = await ledger.append("order/o-17", {
  expect: { next: 0 }, // the stream must not exist yet
  entries: [{ type: "order.placed", data: encode({ total: 4200 }) }],
  writeId: crypto.randomUUID(),
});

if (result.kind === "ok") {
  // result.first === 0. result.next and result.lastHash fence the next append.
}
```

Swap `memory()` for any store and nothing else changes: `sqlite("./ledger.db")` from `@agentick/ledger/sqlite` is the one whose data outlives the process. On a runtime without `node:crypto` (a browser, a bare edge worker), pass a synchronous SHA-256: `createLedger(store, { hash: sha256 })`, with `sha256` from a library such as `@noble/hashes`.

## Typed streams, folds and deciders

`@agentick/ledger/streams` gives a stream a meaning on top of the contract: typed, versioned events; a pure fold to a state; a pure decider from state and command to events; one durable step that reads, folds, decides and appends under the fence it read at. One declaration is enough:

```ts
import { createLedger } from "@agentick/ledger";
import { model, refuse, use } from "@agentick/ledger/streams";

interface OrderState {
  status: "new" | "paid" | "shipped";
  lines: Line[];
  total: number;
}

const Order = model<OrderState>()("order", {
  events: {
    placed: { v: 1, schema: Placed },
    paid: { v: 1, schema: Paid },
    shipped: { v: 1, schema: Shipped },
  },
  state: () => ({ status: "new", lines: [], total: 0 }),
  apply: {
    placed: (s, e) => ({ ...s, lines: [...s.lines, e.data] }),
    paid: (s, e) => ({ ...s, status: "paid", total: s.total + e.data.amount }),
    shipped: (s) => ({ ...s, status: "shipped" }),
  },
  commands: {
    pay: (s, cmd: { amount: number }) =>
      s.status === "new" ? [{ type: "paid", data: cmd }] : refuse("already paid"),
    ship: (s, cmd: { carrier: string }) =>
      s.status === "paid" ? [{ type: "shipped", data: cmd }] : refuse(s.status),
  },
});

const orders = use(createLedger(), Order); // createLedger() with no store is the memory store
const paid = await orders.run("o-17", "pay", { amount: 120 }, { writeId: paymentId });
// ok | refused | contended | sealed | archived | too-large, each typed
const { state } = await orders.load("o-17");
for await (const p of orders.project()) if (p.kind === "state") render(p.stream, p.state); // every partition
```

A command handler returns event literals, `{ type, data }`, and the type pairs each name with that name's data; `Order.paid(cmd)` builds the same thing outside the declaration. A `schema` is anything with `parse`; the codec is UTF-8 JSON unless you pass one; an older version is upcast on read; an unknown type decodes to `unknown: true` and never throws, while a known type whose data fails its schema throws `DecodeError` with the position. `writeId` is required, a non-empty string the kernel does not reserve: only you know what "the same payment" is, and a retried one is answered from the receipt with `replayed: true`, where it `landed` and the head state, without deciding again. A `conflict` from another writer is folded in and decided again, up to a budget, then `contended`; a `refusal` appends nothing. `model<S>()` pins the state type so literal unions survive; `model(name, spec)` infers it from `state()`. Bump `version` when `apply` changes meaning, or a cached snapshot from the old meaning is believed. Every piece is reachable below: `Order.events`, `Order.fold`, `Order.decider`, `orders.bound`, `orders.ledger`; `events()`, `fold()`, `decider()`, `bind()` build the same thing by hand; `follow`, `project` and `history` read it, with page-final `checkpoint`s (a JSON object of partition to cursor; save it and hand it back as `from`) that a crashed reader resumes from, and `trimmed` or `stale` marks instead of exceptions when a feed moved. Snapshots are opt-in: `cached(store)` keeps the fold's state in a store of yours, verified against the chain hash before it is trusted; `inStream({ every })` archives the prefix behind a `$snapshot` entry, which is irreversible, carries every fold you list, and throws `SnapshotError` rather than archive a state the codec cannot round-trip. The ledger's own `$` entries are never events. A `view({ sources, where, orderBy, map })` merges several stream types with pure functions, sorted by the key within each flush and in arrival order across them, and `.in(scope)` or `{ scope }` on a repository makes a tenant a leading path segment, `acme/order/17`, pushed down to the store as one prefix. The design and its 25 decisions are in [`src/streams/DESIGN.md`](./src/streams/DESIGN.md).

## Streams, positions and entries

A stream is named by a string like `order/o-17` and holds entries at positions `0, 1, 2, …` with no gaps. An entry is `{ type, data, meta? }` as you propose it, plus what the ledger records: its `stream` and `seq`, the `writeId` of the append that wrote it, whether it is a `snapshot`, its `dataHash`, its place in the stream's integrity chain (`hash`), the chain `format` it was written under, and the store's clock at commit (`storedAt`).

The ledger never interprets `data` or `meta`; they are bytes, and any byte view works (`Uint8Array`, `Buffer`, a `subarray`), copied at the call before anything awaits. Encoding is yours, and so is schema evolution — version in `type` or in `meta`. Only `data` can ever be redacted, so anything erasable belongs there; `meta` is the chain-bound provenance envelope (actor, request id) the ledger never reads. `storedAt` is not an order; if your logic needs time, record it in `data`.

Stream names are well-formed UTF-8, 1–512 bytes, without NUL (`NAME_BYTES_MAX`). Entry types are printable ASCII, 1–255 bytes (`TYPE_BYTES_MAX`). WriteIds are 1–255 bytes (`WRITE_ID_BYTES_MAX`). Names, types and writeIds starting with `$` belong to the ledger. These are the contract's own shape, exported as constants; they only ever widen.

**A stream is a bounded, single-writer-at-a-time object.** Every append reads and moves its head, so one stream takes a few hundred to a thousand appends a second on a networked store and is capped in size. Scale is the number of streams. See [Scale](#scale).

## Appending under the fence

`expect` is what you believe about the stream before your append:

| `expect`                | The append lands only if…                                         |
| ----------------------- | ----------------------------------------------------------------- |
| `{ next: 0 }`           | the stream does not exist                                         |
| `{ next: n }`           | the stream holds exactly `n` positions                            |
| `{ next: n, lastHash }` | it holds exactly `n` positions **and** they are the ones you read |
| `"any"`                 | always: appended at the end, unfenced                             |

`lastHash` compares your belief about the whole prefix, not just its length. Pass it whenever you have it — every `ok` and `conflict` hands it back.

The usual write path reads, decides, and appends at the position it read:

```ts
import type { Ledger, Proposed } from "@agentick/ledger";

declare const ledger: Ledger;
declare function decide(stream: string): Promise<Proposed[]>;

async function writeDecided(stream: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const info = await ledger.info(stream);
    const entries = await decide(stream); // fold what is there, decide what comes next
    const result = await ledger.append(stream, {
      expect: info ? { next: info.next, lastHash: info.lastHash } : { next: 0 },
      entries,
      writeId: crypto.randomUUID(),
    });
    if (result.kind !== "conflict") return;
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 2 ** attempt * 5));
  }
}
```

An append's outcome is decided in this order:

| Result                 | When                                                                        |
| ---------------------- | --------------------------------------------------------------------------- |
| `too-large`            | an entry or the batch is over its limit; nothing is copied or hashed        |
| `ok`, `replayed: true` | this writeId already landed in the stream; the positions are the original's |
| `sealed`               | the stream is sealed                                                        |
| `archived`             | a fenced `expect.next` is below the archived prefix                         |
| `conflict`             | the fence failed                                                            |
| `too-large`            | the stream would pass its limits (a terminal append always fits, see below) |
| `ok`                   | the append landed                                                           |

All of a batch lands contiguously, or none of it does. There is no atomicity across appends, and no append spans two streams. Every `ok`, `conflict` and `sealed` carries the `epoch` it was decided in (see [Identity](#identity-epochs-and-store-ids)).

`append(stream, request, { signal, trace })` takes two options: an `AbortSignal` withdraws the append while it is still queued behind its stream's earlier appends (one already sent to the store settles), and `trace` is handed, uninterpreted, to every observed event of the call so a tracer can parent spans. Its type is the `Trace` parameter of `createLedger<Trace>`, inferred from what your `observe` sink accepts, so a mismatched trace is a type error and no sink ever casts.

## Retries and `writeId`

A `writeId` names one logical append to a stream: generated once, sent verbatim on every retry. It is the only thing the ledger uses to answer "did this land". Never derive it from content: two hosts replaying the same deterministic run produce identical bytes, and only the writeId tells their appends apart. Derive it from the identity of the attempt — run, step, attempt class — so two hosts replaying one run choose the same writeId and only one lands.

The engine retries for you until its deadline (`budget.deadlineMs`, 2 s by default, counted from the moment the append is admitted) — it resolves a lost reply by reading the append's receipt, and backs off with jitter under contention — so a thrown error is rare and always says what you know:

| Thrown               | Meaning                                                                                                                                | Do                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `LedgerUnavailable`  | this call wrote nothing: the store was unreachable or too contended within the deadline, or the ledger refused the call as over budget | retry later                 |
| `LedgerAmbiguous`    | this call may have written and the ledger could not find out                                                                           | retry the identical request |
| `LedgerCursorStale`  | the partition lost history in a failover; resume from `resumeFrom`                                                                     | rebuild from the fork point |
| `LedgerCorrupt`      | the store answered something the contract makes impossible; one such result means one bad read, a run of them means a broken store     | alert, then verify          |
| `LedgerIncompatible` | the store declares a format or schema this engine does not know (at `createLedger`), or a stream is in a format it does not read       | upgrade the engine          |
| `LedgerMisuse`       | a caller bug: `invalid-stream`, `invalid-append`, `invalid-read`, `invalid-cursor`, `write-id-reused`                                  | fix the call                |

All are `LedgerError`s with a `code`, and carry `stream`, `partition`, `writeId`, `attempts` and `epoch` as fields where the engine knows them — all five on a settled append, the stream on a stream read, the partition on a feed read — so a log pipeline can group them. `isLedgerError(error)` recognises them from any copy of the package. After `Unavailable` or `Ambiguous`, retrying the identical request within `guarantees.retention` is safe: if an earlier attempt landed, the retry replays it. A fenced retry is safe forever: past retention it degrades to `archived`, never to a second landing.

A retry is recognised by its writeId for as long as the stream retains the append's entries — until `guarantees.retention` has elapsed since they were archived. Reusing a writeId for a different append — other content, another position, another prefix, a seal added — throws `LedgerMisuse("write-id-reused")`. Exactly-once is therefore exactly-once within retention; dedupe that must last forever belongs in your own state, as "the last source position applied". `createLedger` refuses a store whose retention does not exceed the append deadline, so a single call can never land twice. The full inequality a deployment must hold is `retention > deadline + clock skew + in-flight delay + caller retry horizon`; size retention in days.

## Sealing

`seal: true` ends the batch with a `SEAL` (`"$seal"`) entry; every later append returns `sealed`, except a redaction, whose audit entry is the one thing that can follow a seal. A retried seal replays rather than reporting `sealed`, and the feed delivers the seal like any other entry. A seal with no other entries is the one empty append allowed.

A long stream continues as a new one by sealing with an entry that names its successor. A **terminal append** — at most one entry plus the seal — is exempt from the stream limits, so a stream that has reached its cap can always be continued. A finished stream retires with one final append: `{ entries: [finalSnapshot], seal: true, archivePrior: true }`.

## Archiving

`archivePrior: true` archives every position before the append's first entry, which must be a snapshot of the prefix the fence names — so archiving needs a fence. That first entry may carry the one reserved type a caller is allowed to write, `SNAPSHOT` (`"$snapshot"`), so any reader can tell a fold's anchor from an event; what the snapshot holds is the layer's. What remains always folds to the whole state, and the stream's retained bytes become the append's. Reading below the archived prefix returns `{ kind: "archived", lowWater, anchor }`: `anchor` is the hash at `lowWater - 1`, so the remainder still verifies. Archived positions are never reused; their entries are reclaimed, whole appends at a time, once `retention` has passed.

## Reading a stream

```ts
import type { Ledger } from "@agentick/ledger";

declare const ledger: Ledger;

let from = 0;
for (;;) {
  const page = await ledger.read("order/o-17", from, 100);
  if (page.kind === "archived") {
    from = page.lowWater; // the snapshot is there
    continue;
  }
  for (const entry of page.entries) {
    // fold entry
  }
  from = page.next;
  if (page.atHead) break;
}
```

`next` never passes the stream's end. `info(stream)` returns `{ next, lastHash, lowWater, anchor, sealed, bytes, format, epoch }`, or `null` for a stream nothing was appended to; `info(stream, writeId)` adds `landed`: the positions an append with that writeId took, while its receipt lives, or `null`, so a layer can answer a retried command without deciding it again; `bytes` counts the retained `data` and `meta`, less what redaction nulled. Head reads are **linearizable, per stream**: `info` and `read` reflect every append to that stream that has returned, from any ledger over the same store. `read` verifies what it returns — each entry's `dataHash` against its data, and the chain within the page — and raises `LedgerCorrupt` with the offending position if the store handed back something else; `readAll` verifies each entry's `dataHash` too.

## The feed

Every stream lives in one of a fixed number of **partitions**, and every partition has a feed: everything appended to it, in the order the store sequenced it. Three promises hold for every store: a reader never passes an entry it did not get; each stream's entries arrive in seq order; and an append that started after another returned sits at a greater position, whatever their streams. Nothing else is promised — no order across partitions, and no immediacy: **the feed may trail commits**, and `lagMs` says by how much. `info` is the read that sees everything at once; the feed is the read that scales. Per stream, the feed is prefix-consistent with `read`, and per-stream `seq` is the coordinate a projection uses for read-your-writes, since cursors are opaque.

The feed is history: it serves every entry, archived or not, until `guarantees.retention` has elapsed since it was sequenced.

```ts
import type { Cursor, Entry, Ledger, Partition } from "@agentick/ledger";

declare const ledger: Ledger;
declare function project(entry: Entry): Promise<void>;
declare function rebuild(partition: Partition): Promise<void>;
declare const cursors: Map<Partition, Cursor | null>; // persisted per consumer

async function follow(signal: AbortSignal): Promise<void> {
  for (;;) {
    const ready = await ledger.wait(cursors, signal);
    for (const partition of ready) {
      const page = await ledger.readAll(partition, cursors.get(partition) ?? null, {
        prefix: "order/",
      });
      if (page.kind === "trimmed") {
        // What lay before page.from is gone: this projection is missing it. Stop, alert, rebuild.
        await rebuild(partition);
        cursors.set(partition, page.from);
        continue;
      }
      for (const entry of page.entries) await project(entry);
      cursors.set(partition, page.next);
    }
  }
}
```

- `wait(cursors, signal)` resolves with the partitions that have **sequenced** entries past their cursor — at once if any do — so one call watches many partitions. A committed row the sequencer has not numbered yet is `lagMs`, never a wakeup, so a waiter on a lagging store does not spin. It never loses a wakeup: the store arms its notification before it checks. It rejects with the signal's reason when aborted, with `LedgerCursorStale` when a cursor is past a failover's fork, and with `LedgerUnavailable` when the ledger closes.
- `prefix` filters by stream name. A category is the prefix `category + "/"`; `run/<id>/` is a family. `next` advances even through a filtered page with nothing in it, so a reader of a quiet prefix still makes progress.
- `caughtUp` means no sequenced position existed past `next` when the page was read.
- Cursors are opaque, scoped to one partition of one store, and carry the epoch they were issued in. Never compare or construct them. A cursor from before a lossy failover that points past what survived raises `LedgerCursorStale`; `resumeFrom` is the fork point, and everything derived from entries after it must be rebuilt. A cursor in a layout the store once issued and has since retired is `LedgerCursorStale` from the oldest retained position; one in a layout the store never issued is `LedgerMisuse("invalid-cursor")`.
- **`trimmed` is a rebuild event**, not a place to resume. The feed before `from` is gone. A consumer that was down longer than retention has lost history; only an operator chooses to skip it.
- `end(partition)` is the cursor after everything sequenced so far: `readAll` from it returns only what lands later, which is how a reader starts from now.
- `readStreams(partition, after, limit)` lists the partition's streams in code-point order (`compareStreamNames`: UTF-8 byte order, which is not JavaScript's default `sort`). It is how a trimmed projection rebuilds from heads, how a runtime finds its runs after losing its index, and how "children of X" is answered under a naming convention.

Delivery to a projection is at least once: a consumer that crashes after projecting but before saving its cursor sees those entries again. Make projections idempotent on `(stream, seq)`.

**Forwarding is exactly-once within one ledger.** An append caused by a feed entry uses a writeId derived from the entry's identity `(stream, seq, hash)` — a digest, never the concatenation — and advances its cursor only after the forward returned. The forward's receipt outlives the feed row that could cause its re-delivery, so no further state is needed. Across ledgers it needs `retention(target) ≥ retention(source)`.

## Redaction

```ts
const result = await ledger.redact("order/o-17", 3);
// result.kind: "redacted" (the audit entry sits at result.audit), "already", or "reclaimed"
```

`redact` nulls the entry's `data` in place and, in the same atomic step, appends a `REDACT` (`"$redact"`) entry recording `{ seq, dataHash }` to the stream, so projections learn of it through the feed and the stream carries its own audit. It is allowed on a sealed stream and exempt from the stream limits; it frees the nulled bytes from the stream's `bytes`; and it is idempotent for the life of the stream — a position already nulled is `already`, and nothing is written, so a stream grows by at most one audit entry per position. A position whose entry was reclaimed after archiving is `reclaimed`: there is nothing left to null, and no audit is written. The ledger's own entries (`$seal`, `$redact`) cannot be redacted. The chain stays verifiable: frames cover the data's digest, not its bytes.

Redaction is not erasure. Backups, WAL archives and projections still hold the bytes; erasure is crypto-shredding — encrypt personal data per subject, destroy the key — and `dataHash` over low-entropy plaintext is reversible by brute force, so hash ciphertext, not plaintext. The key management that makes erasure real is not in this package.

## Partitions

```ts
import { partitionOf } from "@agentick/ledger";

partitionOf("run/abc", 256); // the partition, for the life of the store
partitionOf("run/abc+inbox", 256); // the same one: the key stops at the first "+"
```

A stream's partition is FNV-1a (32-bit) of its name up to the first `+`, finalised with fmix32 so names that differ only in a counter still spread evenly, modulo the partition count. Use `+` to keep related streams in one partition, and therefore in one ordered feed. The count is **fixed for the life of a store** — choose it generously at creation; 256 is the default — and the function is fixed forever. Growth is moving whole partitions between cells, fenced by the partition's epoch; a split is not offered, because it would divide a partition's feed and invalidate every cursor on it.

## Identity: epochs and store ids

Three things name a stream's head: its **epoch**, its length and its last hash. The epoch belongs to the partition and moves on at every event that can lose history — a lossy failover, a restore from backup, a handoff to another cell. A commit is conditional on all three, so a commit planned before a failover can never land after it, even when the failover rolled the head back to a byte-identical `(next, lastHash)`. Within an honest epoch a stream's length fixes its prefix, so `lastHash` is what protects against a store whose epoch missed an event, and the epoch is what protects against a rolled-back prefix, which hashes the same.

A store detects its own history loss: it binds the epoch to the backend's generation (the Postgres timeline, a generation file beside a SQLite file) and refuses to serve when they disagree. It is never an operator's job to remember a step during a failover. A store that cannot detect loss declares at most `durability: "host"`; `"failover"` is honest only under synchronous replication with promotion restricted to in-sync standbys.

Every store has a `storeId`, chosen once at creation, carried in `guarantees` and in every cursor; a cursor from another store is refused.

A cursor names the lineage it was issued in as well as the epoch, so a restore can never make a cursor from another world look current: one from an epoch the partition has not reached, or from a lineage of the store it does not know, is `LedgerCursorStale` from the oldest retained position, which is where a consumer that outlived a restore has to start. Two things stay yours. A file restored beside its own generation file (an in-place restore of a backup taken since the last epoch move) is a copy the store cannot tell from the original: restore into a fresh directory, or delete the generation file first. And a restore carries the backup's epochs on from where they were, so a lease fenced off after the backup was taken is not fenced off in the restored store: `fence` the partitions whose leases were live.

## Integrity

Every entry's `hash` chains to the one before it, under the stream's chain **format** (`1` today), fixed when the stream is created and recorded on its head, every entry and every receipt:

```
frame     = SHA-256( u32 len ‖ stream ‖ u16 len ‖ type ‖ dataHash ‖ 0x00 | 0x01 ‖ metaHash
                   ‖ u16 len ‖ writeId ‖ flags )               flags: bit 0 = snapshot
hash(seq) = SHA-256( 0x01 ‖ hash(seq - 1) ‖ u64 seq ‖ frame )
```

with `genesis()` — 32 zero bytes — before a stream's first entry, big-endian integers and UTF-8 strings. The frame covers the digests of `data` and `meta`, never the bytes, so a redacted entry still verifies. Checking a stream is a fold, in the format the entry names:

```ts
import { FORMATS, genesis, sha256, type Entry, type Hash } from "@agentick/ledger";

const hash = sha256();

function verify(entries: readonly Entry[], from: Hash = genesis()): boolean {
  let prev = from;
  for (const entry of entries) {
    const format = FORMATS.get(entry.format)!;
    const metaHash = entry.meta ? hash(entry.meta) : null;
    prev = format.chain(hash, prev, entry.seq, format.frameDigest(hash, { ...entry, metaHash }));
    if (!prev.every((byte, i) => byte === entry.hash[i])) return false;
  }
  return true;
}
```

Start an archived stream's fold from `info.anchor`. The chain detects corruption, divergence after a failover, and accidental edits; `read` runs this check for you. It is **not** tamper evidence — anyone who can write the store can recompute it; for that, publish signed checkpoints of `(stream, next, lastHash)` where the store's operators cannot write.

Hashing is synchronous and SHA-256 (about a microsecond per kilobyte through `node:crypto`). It is the fence's identity as much as a checksum, so a faster non-cryptographic hash is not a substitute. The hash algorithm is a property of the format, not a setting.

## Guarantees and limits

`ledger.guarantees` declares what the store provides; it is not a setting.

| Field        | Meaning                                                                                                                                                                                                          |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storeId`    | names this store in every cursor                                                                                                                                                                                 |
| `durability` | the largest failure an `ok` survives: `memory` none; `process` the process exiting; `host` the host losing power, with the data on its own disk; `failover` the host being lost, with a replica holding the data |
| `retention`  | milliseconds archived entries and their receipts survive, and the feed serves each entry after sequencing; dedupe holds within it; must exceed the append deadline                                               |
| `formats`    | the chain formats the store holds (`reads`) and the one it creates streams with (`writes`)                                                                                                                       |

`ledger.limits` caps `entryBytes`, `batchEntries` (the seal counts), `batchBytes`, and a stream's retained `streamBytes` and `streamEntries`; past `streamBytesSoft` or `streamEntriesSoft`, `ok` reports `nearLimit` — time to continue as a new stream. `DEFAULT_LIMITS` is the portable floor for the limits a caller writes against — 256 KiB entries; 100-entry, 1 MiB batches — and `createLedger` refuses a store below it; stream limits (50 MiB and 50 000 entries by default, soft at 10 MiB and 10 000) are the store's own declaration. A store whose backend has smaller units (DynamoDB items, FoundationDB values) chunks to meet the floor. Large payloads belong in a blob store, referenced from the entry.

## The environment and its bounds

The engine owns no clock, timer, randomness, hash or logger of its own. They come from its environment, with production defaults:

```ts
import { createLedger, memory, sha256, DEFAULT_BUDGET, type LedgerEvent } from "@agentick/ledger";

const ledger = createLedger(memory(), {
  now: () => performance.now(), // monotonic: the engine measures intervals
  random: Math.random,
  hash: sha256(),
  observe: (event: LedgerEvent) => metrics.record(event),
  budget: { ...DEFAULT_BUDGET, deadlineMs: 5_000 },
});
```

This is what makes a run a function of its inputs — the simulation in `/testing` supplies a seeded scheduler as clock, timer and randomness and replays a seed step for step — and it is where the bounds live:

| `budget`        | Default       | Meaning                                                                                                                              |
| --------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `inFlightBytes` | 64 MiB        | payload bytes of appends admitted and not yet settled; past it, `append` is refused with `LedgerUnavailable` before anything is sent |
| `laneDepth`     | 1024          | appends queued behind each other on one stream; likewise                                                                             |
| `deadlineMs`    | 2 000         | how long one `append` has, from admission, before it settles as `ok`, `unavailable` or `ambiguous`                                   |
| `backoff`       | 2 ms … 250 ms | full jitter over a doubling bound before another round, `baseMs` after the first                                                     |
| `pollMs`        | 250           | how often `wait` polls a store that has no `wait` of its own                                                                         |

Overload is refused, never queued: a refusal has sent nothing, so `LedgerUnavailable` stays truthful. The engine bounds appends; reads are single store calls, and the store bounds them.

## Operating

**The ledger emits; your adapter interprets.** There is no logger, no metric name and no tracing dependency in the package. `env.observe` receives every transition of the engine's machine, named as in `specs/EngineOverStore.tla`, plus admission, abort, backoff, a fatal error and `wait`, as a typed event, synchronously, never awaited; an exception in the sink is swallowed and counted (`observeFailed`), so observability is never a correctness path. Each kind carries what the machine knows at that transition, and nothing else:

| Event                          | When                                         | Carries, beyond the call                                                                        |
| ------------------------------ | -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `admitted` / `refused`         | an append passes or fails the budget         | `reason`: `laneDepth` or `inFlightBytes` on refusal                                             |
| `aborted`                      | a queued append was withdrawn by its signal  |                                                                                                 |
| `loaded` / `loadFailed`        | the head read returned, or threw             | `attempt`; `epoch` and the head's `next` once loaded                                            |
| `decided`                      | the decision from one read                   | `decision`: `write`, `conflict`, `sealed`, `archived`, `too-large`, `ok` (a replay)             |
| `commitSent` / `commitReplied` | the compare-and-set was planned, or answered | `applied`: `true` / `false`                                                                     |
| `commitFailed`                 | the store threw                              | `outcome`: `unsent` (certainly nothing) or `unknown`                                            |
| `backoff`                      | the engine waits before another round        | `ms`, `attempt` (the round completed)                                                           |
| `settled`                      | the deadline passed and the call settled     | `outcome`: `ok`, `unavailable`, `ambiguous`; `attempts`; `epoch` and `next` the settle load saw |
| `fatal`                        | a fatal error left the machine               | `code` (the error's), `attempts`                                                                |
| `waitArmed` / `waitWoke`       | a `wait` armed its notification, or returned | `partitions` behind, on waking                                                                  |
| `observeFailed`                | the sink threw                               | `failures` so far                                                                               |

Every event carries `callId` and `elapsedMs`; every event of an append or redaction carries `stream`, `partition`, `writeId` and the caller's `trace`. Spans are pairs per `callId` (`admitted` → `settled` or the final `decided`/`commitReplied`); counters and histograms are projections; a tracer parents spans through `trace`. `LedgerEvent` is a discriminated union, so an adapter switches on `kind` and the compiler says what each carries.

Levels are pulled: `ledger.health()` joins the engine's gauges (in-flight bytes, lanes, deepest lane) to `store.health()`, whose typed core is the contract's own concepts — epoch per partition; pending rows, `lagMs` and the sequencer's last run per partition; the reclaim backlog and when the sweep last ran; the schema — and which a store extends with its own gauges.

What to page on is yours to decide; a starting set: an epoch change you did not plan (a failover, a restore — a `fence` is planned); any `corrupt` event; `lagMs` past its objective for 30 s or a `sequencedAt` that stopped moving; `settled=ambiguous` sustained; `settled=unavailable` above 1% of appends; a consumer within reach of the trim horizon; a `reclaimBacklog` that stops shrinking. Warn on `refused` (an undersized budget or a runaway producer) and on `commitReplied=false` above 20% on one stream (hot fan-in: see [Scale](#scale)). The append deadline is a per-call budget, not a failover budget: Patroni promotions take 10–30 s and RDS failovers 60–120 s, so the layer above owns the longer retry, and `LedgerUnavailable` is its signal.

## Upgrading

Everything the ledger persists or hands out carries the version it was made under. A stream's chain format is fixed at its creation and recorded on the head and on every entry and receipt; a format change is a continue-as-new. The engine keeps every format it has ever shipped (`FORMATS`) and replays a receipt in the receipt's format, so a retry across a deploy is never mistaken for a reuse. A store declares `formats { reads, writes }` and `createLedger` throws `LedgerIncompatible` for one it does not know.

Formats move in two phases, like Kafka's message-format upgrades: deploy engines that read `n+1` and still write `n`; when every engine is upgraded, flip the store's `writes` to `n+1`; retire the `n` write path a release later. Cursors are versioned by the store, which keeps the list of layouts it has retired: a cursor in a retired layout is `LedgerCursorStale` from the oldest retained, one in a layout it never issued is misuse. The store's schema version is persisted and checked on open; versioned write functions coexist during a rollout; migrations expand, then contract. Limits may rise per store; lowering one is a migration: continue-as-new the streams over the new cap first.

## Lifecycle

A `Ledger` owns its store. Disposing it — `await ledger[Symbol.asyncDispose]()`, or leaving an `await using` scope — refuses new calls with `LedgerUnavailable`, lets calls in flight finish so none turns ambiguous (a retrying append stops at its next attempt and settles, instead of hammering the store), ends every pending `wait`, and disposes the store. Disposing twice is disposing once.

## Scale

What scales by adding hardware, and what is bounded by design:

| Dimension               | Scales?                     | Why                                                                                                   |
| ----------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------- |
| Number of streams       | yes                         | a head row, the entries, a receipt per append                                                         |
| Total append throughput | yes, to the partition count | partitions spread across stores; a store per cell                                                     |
| One stream              | **no**                      | each append moves its head: hundreds to a thousand a second over a network; bounded in size           |
| One partition's feed    | no                          | consumed in order; consumer parallelism is the partition count                                        |
| One Postgres cell       | ≈3k appends/s               | under synchronous replication; ≈8k without. Beyond is placement, which is not shipped                 |
| One SQLite file         | ≈240 appends/s at `FULL`    | fsync-bound (measured, Apple SSD, 1 KB entries); ≈4.6k at `NORMAL`, ≈17k at `OFF`, ≈30k in `:memory:` |
| Dedupe memory           | bounded                     | receipts live exactly as long as their entries                                                        |
| Engine, one process     | ~100k appends/s             | synchronous hashing at ~1 µs/KB; the store is the ceiling                                             |

SQLite at `FULL` is the store to measure coalescing against: one fsync per commit makes coalescing queued appends into one transaction a ~20× lever there, and it is deferred until Postgres is measured too (see [Roadmap](#roadmap--known-gaps)).

Within one process, appends to a stream queue behind each other in call order instead of racing. Across processes the store's compare-and-set decides, with jittered retry until the deadline; past it the call fails as `LedgerUnavailable` instead of piling on.

**Hot fan-in is the wrong shape for one stream.** Many senders appending `"any"` to one inbox all contend for its head. Have senders append to their own streams and let a single consumer of their partition — a router — be the one writer of each inbox, batching what it forwards. `"any"` is for low-contention conveniences: cursor streams, audit.

Storage: receipts and feed rows are 40–60% of the bytes for small entries, and a stream that never archives keeps every receipt. The ledger does not bound total storage — only archived data is ever reclaimed — so the layer above owns the archive and continue-as-new discipline; `nearLimit` is the nudge. Capacity: live bytes = Σ retained stream bytes; feed bytes ≈ rate × retention × ~100 B; receipts ≈ retained appends × ~300 B.

## Writing a store

A store is all a backend has to provide. Implement `LedgerStore`, run the suites against it, and `createLedger` makes it a correct ledger. The store never decides anything — not whether a fence held, a retry replayed, or a limit was passed. It reads consistently, writes atomically and conditionally, keeps a feed, and knows its own identity. Each obligation names the [`DESIGN.md`](./DESIGN.md) concern it serves.

```ts
interface LedgerStore extends AsyncDisposable {
  readonly backend: string;
  readonly partitions: number;
  readonly guarantees: Guarantees; // storeId, durability, retention, formats
  readonly limits: Limits;
  load(
    stream: StreamName,
    writeId?: WriteId,
  ): Promise<{ epoch: number; head: Head | null; receipt: Receipt | null }>;
  commit(stream: StreamName, ifHead: HeadId, write: Write): Promise<boolean>;
  readStream(stream: StreamName, from: Seq, limit: number): Promise<StreamSlice>;
  readPartition(partition: Partition, cursor: Cursor | null, read: FeedRead): Promise<FeedPage>;
  readStreams(
    partition: Partition,
    after: StreamName | null,
    limit: number,
  ): Promise<StreamListing>;
  behind(cursors: ReadonlyMap<Partition, Cursor | null>): Promise<Partition[]>;
  end(partition: Partition): Promise<Cursor>;
  wait?(cursors: ReadonlyMap<Partition, Cursor | null>, signal: AbortSignal): Promise<void>;
  fence?(partition: Partition): Promise<number>;
  health(): Promise<StoreHealth>;
}
```

| Member          | Concern | Obligation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guarantees`    | 1, 11   | `storeId` chosen once and persisted; `formats` the store holds and writes; `retention`; an honest `durability`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| epoch           | 1       | Per partition. Bound to the backend's generation (Postgres timeline, SQLite generation file) and checked on open and periodically: on disagreement, refuse to serve until the fork is recorded. Moving the epoch and recording each partition's fork point is one operation; `fence` records the fork at the feed's end, so no cursor turns stale. Never reset: a restore carries the backup's epoch and moves it on. A cursor from epoch _e_ at position _p_ is stale iff _p_ exceeds the lowest fork recorded for any epoch ≥ _e_; `resumeFrom` is that fork in the current epoch. Where the backend can be restored to a point the epoch number does not distinguish (a file), the cursor names its lineage too, and you keep every lineage's forks and where it ended.                                          |
| `load`          | 1, 3, 4 | The partition's current epoch, the head and, given a writeId, its receipt — **from one read that observes every commit that has taken effect**, reply received or not. Never served by a standby or an eventually consistent read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `commit`        | 1, 2    | Apply the head, the entries, the receipt, the archive marker, the redaction when `write.redact` is set, and the feed row **all or nothing, only if the partition's epoch is `ifHead.epoch` and the head is `(ifHead.next, ifHead.lastHash)`** — `next: 0` with `genesis()` names a stream that does not exist — as one server-side step. Stamp `storedAt` from the store's clock, monotone per partition. `false` means the condition did not hold and nothing was written.                                                                                                                                                                                                                                                                                                                                         |
| receipts        | 4       | One per append, scoped to its stream, kept exactly as long as its entries. Reclaim archived entries whole appends at a time, once `retention` has elapsed since archiving, below a position, by a sweep driven by the store's clock from the store's own calls (the clocked suite advances an injected clock and expects the next call to see the effect) and, in a durable store, from a timer as well. Stamp and measure on the store clock held to the monotonic clock's pace within one handle, so a wall clock that steps forward reclaims nothing early while that handle lives; across handles and restarts the retention margin is the guard. Report how far the two have parted, and how far the newest stamp is ahead of the clock, in your `StoreHealth` extension. A feed row never outlives its entry. |
| `readStream`    | 3       | The epoch, the head, the hash the slice chains from (`genesis()` at 0, the anchor at `lowWater`) and every entry still present in `[from, from + limit)`, archived or not, with the same consistency as `load`. Below `lowWater` and at or past `next` the engine answers from the head without the slice, so the anchor and `lastHash` will do there.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| cursors         | 1, 11   | A cursor encodes its layout's version, the `storeId`, the partition, the lineage and the partition's epoch when it was issued, and the next feed position to read; positions are one per entry. `null` is the oldest retained position and is never `trimmed`. A cursor at the feed's end is valid and caught up; one past it, or of another partition or store, is `LedgerMisuse("invalid-cursor")`; one from an older epoch past the lowest fork since is `LedgerCursorStale` with the fork as `resumeFrom`; one from an epoch the partition has not reached, from a lineage you do not know, or in a layout you once issued and have retired is `LedgerCursorStale` from the oldest retained; one in no layout you ever issued is `invalid-cursor`. Keep the list of retired layouts.                            |
| `readPartition` | 3, 10   | The feed after `cursor`, which may trail commits: never skipping a position a later page would return, each stream in seq order, an append that started after another returned at a greater position. Scan at most `max(limit, a bound of yours)` positions and return at most `limit` matches, with `next` one past the last position scanned, so a reader of a quiet prefix makes progress. `caughtUp` is about sequenced positions; `lagMs` is the age of the oldest committed-but-unsequenced row (0 when none); below the oldest retained position, `trimmed`.                                                                                                                                                                                                                                                 |
| `readStreams`   | 10      | The partition's stream names in code-point order after `after`, at most `limit`, with `atEnd`: UTF-8 byte order (Postgres `COLLATE "C"`, SQLite `BINARY`, `compareStreamNames` in JavaScript), never the default `sort`, which orders UTF-16 code units.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `behind`        | 3       | Which of the cursors have a **sequenced** position past them. Pending rows are not positions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `end`           | 3       | The cursor after the partition's last **sequenced** position: `readPartition` from it is empty and caught up until a later commit is sequenced. Every store knows it for free (a row count, a head table).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `wait`          | 6       | Optional: resolve once any cursor is behind or `signal` aborts (resolve, not reject: the engine rejects with the signal's reason). **Arm the notification, then check the cursors**, so a commit between the two is not lost; wake from the sequencer, once per batch. Without it the engine polls `behind`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `fence`         | 1       | Optional: move the partition's epoch on and record a fork at the feed's end, so every commit planned in the old epoch returns `false` and no cursor turns stale. How a router freezes a partition to copy it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `health`        | 12      | The contract's levels as data: epoch per partition; per partition the pending rows, `lagMs` and `sequencedAt` (the sequencer's last run, or the last commit's stamp where you sequence in `commit`); `reclaimBacklog` and `sweptAt`; the schema version. Extend `StoreHealth` with your own gauges. Cheap enough to poll every few seconds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| values          | 7       | Hand out values the store no longer references; keep none it was given.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| errors          | —       | Throw `LedgerUnavailable` when an operation certainly did nothing — a refused connection, a server error response such as a serialization failure — and no copy of it, a driver's retransmit included, reached the store; anything else from `commit` is treated as "may have written", from a read as "unavailable". Bound every call and throw: the engine has no timeout of its own.                                                                                                                                                                                                                                                                                                                                                                                                                             |

Prove it in your own test file:

```ts
import { runLedgerSimulation, runLedgerStoreConformance } from "@agentick/ledger/testing";
import { myStore } from "./my-store.js";

runLedgerStoreConformance("my-store", (options) => myStore(options));
runLedgerSimulation("my-store", (options) => myStore(options), [1, 2, 3, 4, 5, 6, 7, 8]);
```

`options` is `{ partitions, now, retention, limits? }`: honour the clock and the retention so reclaim, trim and `storedAt` are tested, and the limits so the stream-limit decisions are. `runLedgerStoreConformance` runs three suites: the **seam suite**, which calls your store directly and has one test per obligation above (it is what catches a compare-and-set without the hash or the epoch, a split load, a wait that checks before it arms, a cursor without an epoch or judged against the latest fork instead of the lowest, a listing in UTF-16 order, and a store that keeps the caller's objects); the **contract**, through the engine; and the **clocked obligations**, including exactly-once forwarding within one ledger and its failure across two. The **simulation** runs several ledgers and a feed reader against your store through a seeded scheduler that releases one store call at a time — commits refused unsent, landed with the reply lost, landed twice, landed late after the engine moved on, failed without landing; loads failed; outages that outlast the deadline — and checks the contract on what is left, identifying each landing by its writeId and `storedAt`: every live landing survives at its positions and no lost one does; every definite result is truthful about the call's own landings; a fence taken from the head the stream still has never conflicts; every writeId lands once; data matches its hash; the chain holds; only redactions follow a seal; the reader never sees a position twice or out of order within an epoch, and under a finite retention it sleeps past it and rebuilds. A seed replays exactly, outcomes included.

Two capabilities a store may declare unlock more: **`Lossy`** (`checkpoint(): void` marks what a replica would hold, `failover(): void` promotes it and must move every epoch on; `memory()` has both) makes the simulation fail over lossily and check that no commit planned in a dead epoch lands and that cursors across the fork are stale exactly when they should be — `reaches every path it checks` then requires `failover` and `reader:stale`; **`Durable`** (`reopen(): Promise<LedgerStore>`, another handle on the same data; `loseGeneration(): Promise<void>`, what a copy without the backend's generation does) makes the seam suite check that identity, heads, entries, listing and cursors survive a reopen, that handles opened together agree on the `storeId`, and that a lost generation moves every epoch on and forks at the feed's end. The suite detects both by duck typing and skips, saying so, when they are absent. `runLaggingConformance(label, makeStore)` wraps your store in a feed that trails its commits (`lagging`) and proves the engine does not spin on it; run it too.

### Postgres

A dedicated cluster per cell — never shared with business tables, whose long transactions would otherwise block pruning on the hot rows. Run the ledger's statements at READ COMMITTED.

```sql
ledger_meta  (store_id uuid, schema_version int, format_writes int, timeline bigint, last_sweep_at timestamptz)
epochs       (partition int primary key, epoch int)
forks        (partition int, epoch int, position bigint)                 -- where each past epoch's feed ended
streams      (id bigint primary key, name text unique, partition int, format int,
              next bigint, last_hash bytea, low_water bigint, anchor bytea, sealed bool,
              bytes bigint)                                              with (fillfactor = 70)
entries      (stream_id bigint, seq bigint, type text, data bytea, meta bytea, data_hash bytea,
              hash bytea, snapshot bool, stored_at timestamptz, primary key (stream_id, seq))
appends      (stream_id bigint, first bigint, last bigint, write_id text, prev_hash bytea,
              last_hash bytea, digest bytea, format int, primary key (stream_id, first),
              unique (stream_id, write_id))                              -- the receipts
archives     (stream_id bigint, low_water bigint, archived_at timestamptz)
feed_pending (partition int, stream_id bigint, first bigint, last bigint, committed_at timestamptz)
feed         (partition int, position bigint, stream_id bigint, seq bigint, sequenced_at timestamptz,
              primary key (partition, position))                         -- range-partitioned by position
feed_heads   (partition int primary key, next bigint, sequenced_at timestamptz)
```

- **`commit`** is one `VOLATILE` plpgsql function in one autocommit round trip: read the partition's epoch and return `false` if it differs; `UPDATE streams … WHERE id = $1 AND next = $2 AND last_hash = $3` (`INSERT … ON CONFLICT DO NOTHING` to create); if a row was affected, insert the entries, the receipt, an `archives` row stamped with the store clock when `head.lowWater` advances, null the redacted entry's `data` when asked, and a `feed_pending` row stamped `clock_timestamp()`. Under READ COMMITTED a lost race affects zero rows and returns `false`; a SQLSTATE error means the call rolled back, so it is `LedgerUnavailable`. Only a dropped connection mid-call is ambiguous.
- **The sequencer** numbers the feed per partition: `SELECT … FROM feed_heads WHERE partition = $1 FOR UPDATE`, then — in a **separate statement after the lock**, inside a `VOLATILE` function so it takes a fresh snapshot — delete the pending rows in `(committed_at, stream_id, first)` order and insert them into `feed` at the next dense positions, advance the head, stamp `sequenced_at`. Never number feed positions with a sequence or `bigserial`: allocation order differs from commit order, and a reader passes a position whose row is not yet visible, skipping it forever. One supervised sequencer process cycling the partitions (or N with `pg_try_advisory_lock(partition)`), woken by polling `feed_pending` every few milliseconds or by `NOTIFY` once per batch from the sequencer itself — never once per commit, which serialises commits and fails them when the queue fills. The sequencer is part of the store's liveness: heartbeat it, state its lag objective (p99 under 100 ms at design throughput; page at 5 s).
- **Reads.** `readPartition` and `behind` count sequenced positions only (`feed_heads.next`); `feed_pending` is `lagMs` and health. Head reads (`load`, `readStream`) go to the primary. Replicas may serve sequenced feed positions and nothing else.
- **Epoch.** Persist `pg_control_checkpoint().timeline_id` in `ledger_meta.timeline`; on every connection open and each sequencer tick, compare it: if the timeline moved and the epochs did not, raise `LedgerCorrupt("epoch behind timeline")` from every call until `ledger_fork(reason)` runs — one plpgsql function that bumps every partition's epoch and writes a `forks` row per partition with `feed_heads.next`, leaving `feed_pending` alone (those rows survived and must be sequenced). Ship the promotion hook (Patroni `on_role_change`, an RDS event) that calls it. A restore from backup goes through the same function, followed by the verifier (below) before traffic.
- **Retention.** Trim the feed **by position**: time selects a position (`min(position) where sequenced_at > now() − retention`), and everything below it is dropped — by dropping position-range partitions of `feed`. Never range-partition by time and drop by time: `committed_at` is not monotone in position and dropping by it removes live positions mid-feed, which violates never-skip. Reclaim `entries` and `appends` below `low_water` once `archived_at + retention` has passed, in a sweep that records `last_sweep_at` and refuses to run when the clock has jumped past its tolerance since.
- **Operations:** `idle_in_transaction_session_timeout` and `statement_timeout` on the cell; per-table autovacuum on `feed_pending` (a queue table) and `streams`; one xid per append plus one per sequencer batch, so freeze vacuum must keep up with the append rate; `default_toast_compression = lz4`; `data_checksums` on at `initdb`, `full_page_writes = on`, `synchronous_commit = remote_apply` with a quorum of in-sync standbys for `durability: "failover"`, otherwise `on` and declare `"host"`. The application role gets `EXECUTE` on the `SECURITY DEFINER` functions and `SELECT` on the read views, never DML on the tables.
- **Tooling that ships with the store:** `ledger-verify` (chain per stream from anchor to head against `streams.last_hash`; receipts recomputable; feed dense and per-stream ordered; `feed_pending ∩ feed = ∅`; `forks` consistent with the epochs), run as a paced scrub on a schedule and required green before a restored store takes traffic.

### SQLite

Shipped as `@agentick/ledger/sqlite`, on `node:sqlite` (Node 22.13 or later), one file per store:

```ts
import { sqlite, MEMORY } from "@agentick/ledger/sqlite";

await using ledger = createLedger(sqlite("./ledger.db")); // or sqlite(MEMORY) for a test
```

One writer at a time, so `commit` is a single `BEGIN IMMEDIATE` transaction that checks the head, writes, and assigns feed positions itself; no `feed_pending`, `feed_heads` or sequencer. A store written to this section from the documentation alone passed the suites on its first run (review 5); the shipped store grew from it. Its shape:

```
meta        (store_id, schema, partitions, format_writes, generation, swept_at, last_fork_reason)
generations (ordinal pk, generation)                                      -- the file's lineage, oldest first
partitions  (partition pk, epoch, feed_next, feed_low, last_stored_at)   -- feed_low answers `trimmed` and `null`; last_stored_at keeps storedAt monotone across a reopen
forks       (partition, generation, epoch, position)
streams, entries (…, write_id, stored_at), appends, archives
feed        (partition, position, stream_id, seq, stored_at, pk (partition, position))
```

`commit`: `BEGIN IMMEDIATE`; read the partition row and the stream row; compare `(epoch, next, last_hash)`; write everything, assigning positions from `feed_next` and stamping `max(clock, last_stored_at)`; `COMMIT`. An error before `COMMIT` rolled back and is `LedgerUnavailable`, a sweep that fails on the way in included; an error from `COMMIT` itself is ambiguous and propagates as it is. Open: read `meta` **inside** the first `BEGIN IMMEDIATE`, since two processes may open one new file together; refuse a `storeId`, partition count or schema that disagrees. Generation: a random token beside the database file (`<path>.generation`, written to a temporary file, fsynced and renamed into place before the `COMMIT` that records it) and a copy in `meta`; at open, a disagreement forks every partition at its feed's end under a new generation, since a restore that copied the file without it is a lossy failover; while open, a disagreement seen on the sweep timer means the file changed under the handle, and every call is `LedgerCorrupt` until it is reopened. A second handle on the same file needs no such care: the epoch and the generation are read on every call, never cached. Cursors carry the generation: one from an earlier generation is judged against that generation's forks and where it ended, one from a generation the file never saw is stale from the oldest retained, and `failover()` carries the live lineage's forks into the restored file at the lowest position where it left the replica's history, so a reader that followed a lineage which had itself lost positions below the replica's end is told so. Ordinary rowid tables (a `WITHOUT ROWID` entries table costs 3–4× the space for kilobyte payloads); WAL mode, refused when the file system cannot provide it; `secure_delete=FAST`; `journal_size_limit` 64 MiB; a short `busy_timeout` (100 ms), so a commit blocked by another process's write is `LedgerUnavailable` and the engine backs off asynchronously instead of the handler spinning on the event loop. `load` and `readStream` read inside a transaction, since another process may commit between two statements. `wait` is an in-process wake on commit plus a poll (`pollMs`, default 250 ms), because another process's commit raises no event. `synchronous` decides the declared durability: `FULL` (default, with `fullfsync` and `checkpoint_fullfsync`) survives power loss and declares `"host"`; `NORMAL` may lose the last commits on power loss and `OFF` may also corrupt the file, both survive the process exiting and declare `"process"`; `MEMORY` declares `"memory"`. The sweep runs on the store's own calls once something is due and on a timer (`sweepIntervalMs`, default 60 s). Stamps and the sweep's horizon come from the store clock held to the monotonic clock's pace within this handle; `health().clockSkewMs` says how far the wall clock has run ahead (past an hour the pace re-anchors, taking it for a host that slept), and `stampsAheadMs` how far the newest stamp in the file is ahead of the clock now, which the sweep waits out. Across handles and restarts, the retention margin is the guard. A full disk stops the sweep too, since a `DELETE` writes to the WAL: `PRAGMA wal_checkpoint(TRUNCATE)` gives the WAL's space back, then `sweep()`; never delete from `entries` by hand. `checkpoint()`/`failover()` (`Lossy`) copy the file with `VACUUM INTO` and restore it, refusing a replica of another store; a file store is `Durable` (`reopen()`, `loseGeneration()`). `better-sqlite3` is the alternative below Node 22.13; the store is written against `node:sqlite` only.

### DynamoDB and FoundationDB

Both fit the seam. DynamoDB: `TransactGetItems` for `load`, `TransactWriteItems` conditioned on the head for `commit`, with entries packed into chunk items (a 100-entry batch is over the 100-action cap; a 1 MiB batch is over the 400 KB item cap); one stream tops out near 100 appends/s on the WCU cap; DynamoDB Streams does not fit the feed, a per-partition pending item plus a sequencer does; `wait` or a summary item is needed, since idle polling of hundreds of partitions costs real money; global tables are last-writer-wins and break the compare-and-set. FoundationDB: serializable transactions give the CAS and the consistent load; `not_committed` is `LedgerUnavailable` and `commit_unknown_result` is `LedgerAmbiguous`; values cap at 100 KB so entries chunk; versionstamped keys give a never-skipping feed with no sequencer, though positions are then not portable across clusters.

## API

### `@agentick/ledger`

| Export                                                                                                                  | Kind                  | Purpose                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createLedger(store?, env?)`                                                                                            | function              | a `Ledger` over a store it owns; no store is the memory store                                                                                     |
| `LedgerEnv` · `Budget` · `DEFAULT_BUDGET` · `LedgerEvent`                                                               | type, constant        | the environment: `now`, `random`, `hash`, `sleep`, `observe`, `budget`; the observed event                                                        |
| `memory(options?)` · `MemoryOptions` · `MemoryStore`                                                                    | function              | the in-memory store: `{ partitions?, limits?, retention?, now?, storeId? }`; `checkpoint()`/`failover()`/`fence()` for tests                      |
| `/sqlite`: `sqlite(path, options?)` · `MEMORY` · `SqliteOptions` · `SqliteStore` · `SqliteFileStore` · `SqliteHealth`   | function, type        | the SQLite store: a file, or `MEMORY`; options add `synchronous`, `pollMs`, `sweepIntervalMs`; `sweep()`, `fence()`, `Lossy`; a file is `Durable` |
| `Ledger`                                                                                                                | interface             | `append`, `info`, `read`, `readAll`, `end`, `readStreams`, `wait`, `redact`, `health`, disposal                                                   |
| `AppendRequest` · `AppendOptions` · `Expect` · `Proposed` · `AppendResult` · `RedactResult`                             | type                  | appending and redacting                                                                                                                           |
| `Entry` · `Head` · `StreamInfo` · `Landed` · `StreamPage` · `StreamListing`                                             | type                  | reading                                                                                                                                           |
| `FeedPage` · `FeedQuery` · `Cursor` · `Partition`                                                                       | type                  | the feed                                                                                                                                          |
| `Guarantees` · `Limits` · `DEFAULT_LIMITS` · `StoreHealth` · `LedgerHealth`                                             | type, constant        | what a store declares and reports                                                                                                                 |
| `StreamName` · `Seq` · `Hash` · `WriteId` · `SEAL` · `REDACT` · `SNAPSHOT`                                              | type, constant        | the vocabulary                                                                                                                                    |
| `NAME_BYTES_MAX` · `WRITE_ID_BYTES_MAX` · `TYPE_BYTES_MAX` · `HASH_BYTES` · `RESERVED_PREFIX`                           | constant              | the contract's shape; only ever widens                                                                                                            |
| `LedgerError` · `ErrorContext` · `isLedgerError`                                                                        | error, type, function | the base of every error, its fields; recognises one from any copy                                                                                 |
| `LedgerUnavailable` · `LedgerAmbiguous` · `LedgerCursorStale` · `LedgerCorrupt` · `LedgerIncompatible` · `LedgerMisuse` | error                 | see [Retries](#retries-and-writeid)                                                                                                               |
| `LedgerStore` · `HeadId` · `StreamRead` · `Loaded` · `Receipt` · `Write` · `NewEntry` · `StreamSlice` · `FeedRead`      | type                  | the store seam                                                                                                                                    |
| `Lossy` · `Durable`                                                                                                     | type                  | capabilities a store declares for the suites: lossy failover; reopen and lost generation                                                          |
| `emptyHead(format)` · `isHead(head, id)` · `copyHead(head)` · `sameBytes(a, b)`                                         | function              | the head helpers the engine and the stores share                                                                                                  |
| `partitionOf(name, partitions)` · `compareStreamNames(a, b)`                                                            | function              | a stream's partition; the one order stream names are listed in                                                                                    |
| `assertStreamName(name)`                                                                                                | function              | rejects an invalid stream name as `LedgerMisuse`                                                                                                  |
| `sha256()` · `assertSha256(hash)` · `Hasher`                                                                            | function, type        | the runtime's synchronous SHA-256, or throws; the vector check; the hasher's shape                                                                |
| `FORMATS` · `ChainFormat` · `FORMAT`                                                                                    | constant, type        | every chain format ever shipped, by number; the current one                                                                                       |
| `frameDigest(hash, frame)` · `chain(hash, prev, seq, frame)` · `batchDigest(hash, frames)` · `Frame`                    | function              | format 1's chain functions                                                                                                                        |
| `genesis()`                                                                                                             | function              | a fresh first predecessor                                                                                                                         |

### `@agentick/ledger/testing`

| Export                                                                                                          | Purpose                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `runLedgerStoreConformance(label, makeStore)`                                                                   | the seam suite, the contract through the engine, and the clocked obligations                                                           |
| `runLedgerStoreSeamConformance(label, makeStore)`                                                               | the seam suite alone                                                                                                                   |
| `runLedgerConformance(label, makeLedger)`                                                                       | the contract, for a backend that implements `Ledger` itself                                                                            |
| `runLedgerSimulation(label, makeStore, seeds, options?)` · `simulate` · `SimulationOptions` · `SimulationTrace` | the contract under seeded, replayable faults; `options` set the fault rate, retention, failover and whether every path must be reached |
| `runLaggingConformance(label, makeStore)` · `lagging(store, { now, delay })` · `LaggingOptions`                 | the engine over a feed that trails its commits: no spin, `caughtUp`/`lagMs`/`health` mean sequenced positions                          |
| `Scheduler` · `scheduledEnv` · `mulberry32` · `FAULT_PATHS`                                                     | the deterministic scheduler and the faults a store will meet                                                                           |
| `StoreOptions` · `MakeStore` · `eventually` · `drainFeed` · `entriesPage` · `foldChain` · `propose`             | what a factory is handed; lag-tolerant helpers; the chain fold; a correctly chained write for seam tests                               |

### `@agentick/ledger/streams`

| Export                                                                                                                                          | Kind             | Purpose                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| `events(pattern, defs, { codec? })` · `StreamType` · `EventDef` · `EventDefs` · `Schema` · `Codec` · `json` · `isLedgerEntry`                   | function, type   | typed, versioned events with upcasters; constructors by name; `encode`/`decode`; which entries are the kernel's own |
| `Event` · `Known` · `Redacted` · `Unknown` · `Decoded` · `Proposal` · `Infer` · `Constructors` · `DecodeError`                                  | type, class      | what decoding yields, what a decider proposes, what a writer bug throws                                             |
| `fold(events, spec)` · `fold<S>()(events, spec)` · `Fold` · `FoldSpec` · `AnyFold`                                                              | function, type   | a pure fold with `name` and `version`; the typed form pins the state                                                |
| `decider(fold, handlers)` · `refuse(reason, detail?)` · `isRefusal` · `Decider` · `Handler` · `Handlers` · `CommandOf` · `Refusal`              | function, type   | pure `(state, command) → event literals \| refusal`                                                                 |
| `bind(ledger, decider, options?)` · `Bound` · `BindOptions` · `RunOptions` · `RunResult` · `BindingEvent`                                       | function, type   | `run`, `load`, `history`, `follow`, `project` over a ledger; a lane per stream per ledger; `observe`                |
| `model<S>()(name, spec)` · `model(name, spec)` · `use(ledger, model, options?)` · `Model` · `ModelSpec` · `Appliers` · `Repository`             | function, type   | the one-declaration rung, addressed by id                                                                           |
| `inStream({ every, folds? })` · `cached(store, { every? })` · `Snapshots` · `SnapshotStore` · `Snapshot` · `SnapshotKey` · `snapshotMap()`      | function, type   | snapshots in the stream (irreversible) or in a store of yours, verified against the chain                           |
| `load(ledger, fold, stream, options?)` · `Folded` · `LoadOptions` · `LoadEvent` · `InStreamSnapshot` · `SnapshotError`                          | function, type   | a fold's state at the head, or at `until`, with the fence it was read under and where a writeId landed              |
| `follow` · `project` · `history` · `feedReadable` · `FollowOptions` · `Checkpoint` · `FeedItem` · `FeedMark` · `ProjectionItem` · `HistoryItem` | function, type   | readers over the feed and one stream: page-final checkpoints, `trimmed`/`stale`/`archived` as items                 |
| `view({ sources, where?, orderBy?, map? })` · `View` · `ViewSpec` · `ViewItem` · `SourceEvent` · `SourceEvents` · `commonPrefix`                | function, type   | a pure merge of several stream types over the feed, under a scope, ordered per flush                                |
| `assertScope(scope)` · `StreamType.in(scope)` · `Model.stream(id, scope?)` · `scope` on `use`/`bind`/`follow`                                   | function, option | a tenant as a leading path segment                                                                                  |
| `checkpoints.start()` · `checkpoints.now(ledger, { partition? })` · `checkpoints.merge(...)`                                                    | object           | checkpoints made rather than saved: the oldest retained position, after everything sequenced so far, several joined |
| `witness(reads)`                                                                                                                                | function         | `meta` recording what a decider read of other streams                                                               |

## What does not belong here

- **Querying entries by content.** The ledger stores bytes; indexes and views are projections built from the feed.
- **Transactions across streams.** They do not survive partitioning. Cross-stream effects go through the feed: forward with a writeId derived from the source entry. A durable-execution runtime splits each actor into an inbox stream anyone appends to and a history stream one driver folds it into; no two-stream commit is needed.
- **Leases, timers, schedulers.** Liveness. They can be built on streams; the fence never depends on them. The ledger has no logical clock; time a replay depends on is recorded in `data` by whoever observed it.
- **Principals.** The ledger authenticates nothing; `meta` is the provenance envelope and authorization is a layer. One store is one trust domain: the feed is partition-wide and `prefix` is a filter, not authorization.
- **Consumer groups, retries, dead-lettering, backpressured pipelines.** Built above, on partitions, cursors and the budget.
- **Time-based deletion of live data.** Only archived entries are ever reclaimed, and only after retention.
- **A schema registry.** Versioning lives in `type` and `meta`.
- **Backend operations.** xid wraparound, HOT pruning, NOTIFY queues, item caps: each store's guide, not the core.
- **Coalescing** queued appends into one commit, and **placement** across cells: designed, measured first, not built.

## Roadmap & known gaps

- **Stores:** Postgres next, with the sequencer, the epoch binding, `ledger_fork`, the verifier and the runbook above. The SQLite store has no verifier yet: a chain scrub from anchor to head per stream, to run before a restored file takes traffic.
- **Above the streams layer:** reactions and process managers (at-least-once over `follow`, exactly-once as `StepOnLog` on a stream of their own); continue-as-new; the durable-execution runtime on the inbox/history split.
- **Placement** across cells and partition handoff: `fence` and the per-partition epoch are in the seam; the router is designed, not built or modelled.
- **Coalescing** is measured: a ~20× lever on SQLite at `synchronous=FULL`; it waits for the Postgres measurement before it changes the engine's commit shape.
- **A `$ledger` system stream** recording epoch moves, restores, format flips and redactions is specified in DESIGN.md and not yet written.
- **Signed checkpoints** that would make the chain tamper evidence are described, not implemented.

## Verified by

- [`DESIGN.md`](./DESIGN.md) — the twelve concerns every obligation, test and model is traced to; where a clause is not yet backed, it says so.
- `specs/` — TLA+ models with controls that must fail and reachability checks that must be reached ([specs/README.md](./specs/README.md)): the contract, redaction included; the engine over the seam under lost, duplicated, delayed, late and falsely refused messages, failing loads and lossy failover, with a refinement to the contract's stream; the feed sequencer with causal order, trimming and liveness; the feed across a lossy failover; the wait protocol; exactly-once forwarding; the idempotency window as a clock inequality; durable steps on a stream; and the engine's own recorded runs, accepted as behaviours of its model (`EngineTrace.tla`, twenty-three scenarios, with five hand-written runs it must refuse). `check.sh` also fails when a model or control the documents name is missing.
- `src/testing/seam.ts` — the store seam directly, one test per obligation.
- `src/testing/conformance/` — the contract through the engine, by section, and the clocked obligations with an injected clock, retention and limits.
- `src/testing/simulate.ts`, `scheduler.ts`, `faults.ts`, `oracle.ts` — the contract under seeded, replayable faults and lossy failover with a reader in the loop that sleeps past retention and rebuilds, every checked path asserted reached, the oracle's rules named after the models' invariants, and the oracle itself tested against a stale-replica store and a lossy checkpoint.
- `src/testing/lagging.ts` — a feed that trails its commits, and what `wait`, `caughtUp`, `lagMs` and `health` must mean over it.
- `src/__tests__/machine.spec.ts` — the append machine as a table: every phase against every input, and that it refuses the rest.
- `src/streams/__tests__/` — the streams layer: codecs and upcasters, the snapshot property (a fold from any snapshot equals the fold from scratch), `run` under rivals, faults and snapshots, the readers across trims and failovers, the one-declaration rung, and one test per finding of its review.
- `src/__tests__/engine/` — the engine's declarations, bounds, failover identity, every retry path and boundary (disposal included), store answers as inputs, reads, wait, every observed event kind, lifecycle over scripted stores, and the recorded runs that `specs/EngineTraces.tla` must equal.
- `src/__tests__/memory.spec.ts`, `chain.spec.ts`, `partition.spec.ts` — the memory store's cursors and fences; golden vectors from independent implementations of the frame, the chain and the partition hash.
- `src/__tests__/sqlite.spec.ts` — the three suites over a file and over `:memory:`, the lagging feed and the simulation; then what they do not reach: durability by `synchronous`, refused opens, reopen, a file restored without its generation, a diverged copy, a restored copy that reached the original's epoch number, a lineage that lost positions below the replica it then failed over to, a replica of another store, a cursor from an epoch not reached or a lineage not known, a second handle through a lost generation, a generation changed under an open handle, the real-clock sweep, the clock clamp and its re-anchor, byte-order listing at scale, two processes appending through the compare-and-set, and a waiter woken by another connection.

Run the models with `pnpm --filter @agentick/ledger specs` (Java 11+).
