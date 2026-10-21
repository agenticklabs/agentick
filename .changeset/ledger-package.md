---
"@agentick/ledger": minor
---

`@agentick/ledger` — a durable ledger: append-only streams under a per-stream fence, over
any backend. `createLedger(store, env?)` turns a `LedgerStore` — a linearizable `load` and
an atomic compare-and-set `commit` on the stream's head `(epoch, next, lastHash)` — into a
`Ledger`; the engine — a pure state machine (`step` in `machine.ts`, interpreted by `run`)
over an injected environment (monotonic clock, randomness, synchronous SHA-256, timers, an
`observe` sink, a budget) — decides fences, replays, limits, retries and verification once,
for every store. The design is stated as
twelve concerns in `DESIGN.md`, each traced to its tests and models.

An append lands only at the position the writer expects (optionally the exact prefix, by
`lastHash`), all of a batch or none of it, and a position once written holds its entry for
the life of its epoch. A retry is recognised by its caller-generated `writeId` through a
receipt that lives exactly as long as the append's entries; reuse for a different append is
refused. Results are discriminated (`ok`, `conflict`, `sealed`, `archived`, `too-large`), and
`ok`, `conflict` and `sealed` carry the epoch; thrown errors are branded, carry
`stream`/`partition`/`writeId`/`attempts`/`epoch` as fields where the engine knows them, and
say what is known: `LedgerUnavailable` (wrote nothing), `LedgerAmbiguous` (may have written),
`LedgerCursorStale`, `LedgerCorrupt`, `LedgerIncompatible`, `LedgerMisuse`.

Streams live in a fixed number of partitions, each with its own epoch; `readAll` pages a
partition's feed (never skipping, each stream in seq order, an append that started after
another returned at a greater position, `trimmed` past retention, `prefix` filtering),
`readStreams` lists a partition's streams in code-point order, `end` is the cursor after everything sequenced so far, `wait` watches many partitions
without spinning on a lagging feed, `redact` nulls an entry's data with an audited `$redact`
entry and answers `redacted`, `already` or `reclaimed`, and `health` joins the engine's gauges
to the store's: the contract's own levels as data, which a store extends. `env.observe`
receives one typed event per transition, carrying what the machine knows at that transition
and nothing else; the ledger emits and never interprets. Every entry is hash-chained under a
recorded chain format over a frame that binds its type, the digests of its data and meta, its
writeId and its snapshot flag; `read` verifies the chain and `readAll` every entry's
`dataHash`. `DEFAULT_LIMITS` is the portable floor for entry and batch limits.

Ships with `@agentick/ledger/streams` — typed, versioned events with upcasters, pure folds and
deciders, `run` as one durable step under the fence with conflicts folded in and a retried
`writeId` answered from the receipt, `model<S>()(name, spec)` as the one-declaration form,
snapshots in the stream or in a store of yours verified against the chain, and `follow`,
`project`, `history`, `feedReadable` readers with page-final checkpoints and `trimmed`/`stale`
marks instead of exceptions, `view()` as a pure merge of several stream types ordered per
flush, and scopes (`Order.in("acme")`, `{ scope }`) that make a tenant a leading path segment — and with `memory()`
(with `checkpoint()`/`failover()`/`fence()` as a lossy replica for tests), and `@agentick/ledger/testing`: a seam suite that tests a store directly (with
`Lossy` and `Durable` capabilities unlocking failover, reopen and lost-generation tests), a
conformance suite with an injected clock (exactly-once forwarding included), a lagging-feed
wrapper that proves `wait` does not spin, and a deterministic fault simulation with a reader
in the loop that replays a seed exactly, identifies landings by `(writeId, storedAt)`,
rebuilds past a trim, and asserts every path it checks is reached. The design is model-checked
in TLA+ (`specs/`): the contract with redaction, the engine over the store seam under faults,
falsely refused commits and lossy failover with a refinement to the contract's stream, the
feed sequencer with causal order and trimming, the feed across a lossy failover, the wait
protocol, exactly-once forwarding, the idempotency window as a clock inequality, and durable
steps on a stream, each with controls that must fail; the engine's recorded runs are checked
against its model by TLC (trace validation), and `check.sh` also fails when a document names
a model or control that does not exist.
