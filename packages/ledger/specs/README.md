# specs

TLA+ models of the ledger, checked with TLC. `sh check.sh` runs every model that must pass,
every reachability check and every control (about nine minutes); `sh check.sh --full` adds
the runs too large for CI. Requires Java 11+; the jar (tla2tools v1.7.4, SHA-256 pinned)
downloads on first run.

A **control** replaces one definition with a defect (`Op <- Defect` in its `.cfg`) and must
produce its named violation, or the model can no longer see that defect. The specs carry no
control logic. A **reachability check** is an invariant that must be violated, proving the
model reaches what the real invariants talk about. Each model serves concerns in
[`DESIGN.md`](../DESIGN.md), named below. `check.sh` first checks that every model, config
and control the documents name exists here, and that every engine action has a row in the
table below, so a page cannot go stale against the models; before every run it lints the
config — no symmetry under liveness, and every invariant, property and override it names is
defined.

| Model                 | What it is                                  | Concerns | States                                                     |
| --------------------- | ------------------------------------------- | -------- | ---------------------------------------------------------- |
| `Ledger.tla`          | the contract                                | 1, 2, 4  | 384k (small, with redaction), 714k (medium), 13M (two ids) |
| `EngineOverStore.tla` | the engine over the store seam              | 1, 3, 5  | 4.6M                                                       |
| `EngineTrace.tla`     | the code's recorded runs, as behaviours     | 5        | 23 traces, up to 667k                                      |
| `EngineRefines.tla`   | the engine implements the contract's stream | 1        | 9.3M                                                       |
| `FeedSequencer.tla`   | how a durable store builds the feed         | 2, 3, 4  | 622k, with liveness                                        |
| `FeedFailover.tla`    | the feed across lossy failovers             | 1, 10    | 2.7k                                                       |
| `Forward.tla`         | exactly-once forwarding                     | 9        | 589                                                        |
| `Retention.tla`       | the idempotency window as a clock           | 4        | 7k                                                         |
| `WaitWake.tla`        | arm, then check                             | 6        | 13, with liveness                                          |
| `StepOnLog.tla`       | a durable-step machine on a ledger stream   | client   | 88k–153k                                                   |

## Ledger.tla: the contract

Writers append batches over a network that drops, delays and duplicates requests and drops
replies; they give up and retry with the same writeId; every payload is identical, so only
the writeId tells appends apart. Appends may fence on `next` or on the prefix, seal, or
archive the prefix before a snapshot. An archived prefix is reclaimed — positions kept,
writeIds dropped — once no copy of a reclaimed request can still arrive: the retention window.
Entries carry a ghost `uid` that reclaim does not erase, standing for the entry's hash, so a
prefix fence compares identities whether or not receipts are gone. A redaction appends an
audit entry naming the position it nulled, sealed or not, once per position (`MaxRedactions`
bounds them; the small config allows one).

| config                         | override                                                      | expected                        |
| ------------------------------ | ------------------------------------------------------------- | ------------------------------- |
| `LedgerSmall.cfg`              |                                                               | pass                            |
| `LedgerMedium.cfg`             | batches of 1–2, streams up to 3                               | pass                            |
| `LedgerTwoIds.cfg`             | two writeIds per writer: a writer appends again after an `ok` | pass (3 min)                    |
| `LedgerThree.cfg`              | three writers, simulated                                      | pass                            |
| `Ledger.cfg`                   | two ids, batches of 1–2, copies                               | pass (`--full`)                 |
| `LedgerReplayByContent.cfg`    | `Replays <- ReplaysByContent`                                 | violates `FenceIdentity`        |
| `LedgerAnyWithoutKey.cfg`      | `Replays <- ReplaysFencedOnly`                                | violates `AtMostOncePerWriteId` |
| `LedgerReplayUnfencedOnly.cfg` | `Replays <- ReplaysUnfencedOnly`                              | violates `NoFalseRefusal`       |
| `LedgerSealHidesReplay.cfg`    | `Replays <- ReplaysUnlessSealed`                              | violates `NoFalseRefusal`       |
| `LedgerSealLastOnly.cfg`       | `Sealed <- SealedLastOnly`                                    | violates `SealedIsFinal`        |
| `LedgerArchiveDeletes.cfg`     | `Archive <- ArchiveByDelete`                                  | violates `PositionImmutable`    |
| `LedgerArchiveRewrites.cfg`    | `Archive <- ArchiveRewrites`                                  | violates `LogMatchesHist`       |
| `LedgerArchiveUnfenced.cfg`    | `ArchiveFenced <- ArchiveUnfenced`                            | violates `ArchiveIsCovered`     |
| `LedgerReclaimAnytime.cfg`     | `ReclaimAllowed <- ReclaimAnytime`                            | violates `AtMostOncePerWriteId` |

Invariants: `PositionImmutable`, `AtomicBatch`, `AtMostOncePerWriteId`, `FenceIdentity`,
`SealedIsFinal` (nothing but redactions follows a seal — a store that decides "sealed" by
looking at the last entry lets an append through after a redaction, which `SealedLastOnly`
shows), `ArchiveIsCovered` (what remains starts at a snapshot written by a writer that knew
exactly the prefix it archived), `ReclaimedIsArchived`, `NoFalseRefusal` (a conflict, sealed
or archived is never given for a writeId that landed: replay comes first), `LogMatchesHist`
(the log agrees with history at every retained position). Reached: a seal, an archive, a
reclaim, a replay, a conflict, a redaction, and — with three writers (`LedgerReach.cfg`) — an
`archived` result.

## EngineOverStore.tla: the seam

Engines run the machine of `src/machine.ts` against a store: `load` the epoch, the head and
the receipt in one read; decide; `commit` conditional on the epoch and the whole head. They go
back to `load` on a `false`, an unknown outcome, a refused commit or a failed load; the
deadline may pass before any later round (`Deadline`, which `MaxAttempts` rounds force), and
then they `settle` with one more load if a commit's outcome is unknown, or stop. Several
engines run the same request; commits are lost, duplicated, delayed and refused; replies are
lost; loads fail; the store fails over lossily. One request is fenced on the one-entry prefix
its caller read some time before asking, standing for a caller's `lastHash`.

The correspondence between the code's transitions, the model's actions and the events
`env.observe` sees — one list, three names. `step(rules, state, input)` is the pure machine;
`run` in `engine.ts` interprets its effects (`load`, `again`, `commit`) against the store and
the clock and feeds back the inputs:

| transition (`machine.ts` `step`, or around it)                    | action                                | `observe` event               |
| ----------------------------------------------------------------- | ------------------------------------- | ----------------------------- |
| `admit` takes the lane slot and starts the deadline (`engine.ts`) | `Start`                               | `admitted` / `refused`        |
| `load` + `loaded`, verified by `verify.loaded`                    | `Load` (`LoadHead` under `SplitLoad`) | `loaded`                      |
| `load` + `loadFailed` → `again`                                   | `FailLoad` → `Again`                  | `loadFailed`                  |
| `load` + `loaded`, decided to a result (replay first)             | `Decide` → `Finish`                   | `decided=<kind>`              |
| `load` + `loaded`, decided to a planned commit                    | `Decide` → `net`                      | `decided=write`, `commitSent` |
| the store evaluates the CAS                                       | `StoreCommit`                         |                               |
| `commit` + `replied` (`true` ends; `false` → `again`)             | `Reply`                               | `commitReplied=<bool>`        |
| `commit` + `refused` (`LedgerUnavailable`) → `again`              | `Refuse` → `Again`                    | `commitFailed=unsent`         |
| `commit` + `unknown` (anything else, or no reply) → `again`       | `Timeout` → `Again`                   | `commitFailed=unknown`        |
| `unresolved` cleared because the head or epoch moved              | inside `ReadHead`                     |                               |
| `again` with `backoff` waits first (interpreter)                  | (liveness, outside the model)         | `backoff=<ms>`                |
| `load` + `deadline` with nothing unresolved                       | `Deadline` → `unavailable`            | `settled=unavailable`         |
| `load` + `deadline` with a commit unresolved → `settle`           | `Deadline` → `settle`                 |                               |
| `settle` + `loaded` / `loadFailed`                                | `Settle` / `FailSettle`               | `settled=<kind>`              |
| a read reveals misuse → `raise`; a fatal store error              | (not modelled)                        | `fatal=<code>`                |
| a lossy failover of the store                                     | `LossyFailover`                       |                               |
| a commit or a reply lost in flight                                | `DropCommit` / `DropReply`            | (the engine sees `unknown`)   |
| a queued append is withdrawn by its signal                        | (before the machine starts)           | `aborted`                     |
| `wait` arms the store's notification, or returns                  | `WaitWake.tla`                        | `waitArmed` / `waitWoke`      |

| config                         | override                                                            | expected                                           |
| ------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------- |
| `EngineOverStore.cfg`          |                                                                     | pass                                               |
| `EngineDefinite.cfg`           | one engine, no faults, no deadline, fairness                        | pass: `Definite`                                   |
| `EngineTerminatesSmoke.cfg`    | `FairFaulty` at the smallest bound                                  | pass: the liveness spec parses and evaluates       |
| `EngineWide.cfg`               | three messages in flight                                            | pass (`--full`)                                    |
| `EngineTerminates.cfg`         | every fault, fairness on the engine, no symmetry                    | pass: `Terminates` (`--full`, 16 min, 9.3M states) |
| `EngineTrace.cfg`              | `EngineTrace.tla`, one `TraceIndex` per trace in `EngineTraces.tla` | accepted: violates `TraceNotAccepted`              |
| `EngineTrace.cfg`              | `Suite <- Rejected`, per run in `EngineTracesRejected.tla`          | not accepted: `TraceNotAccepted` holds             |
| `EngineRefinesLossy.cfg`       | `EngineRefines.tla`                                                 | pass: refines the lossy abstract stream            |
| `EngineRefinesStrict.cfg`      | `EngineRefines.tla`                                                 | violates `AbsStrict`, exactly at `LossyFailover`   |
| `EngineCasOnNext.cfg`          | `Matches <- MatchesNextOnly`                                        | violates `ChainIntact`                             |
| `EngineHeadOnly.cfg`           | `Matches <- MatchesHeadOnly`                                        | violates `NoFalseConflict`                         |
| `EngineSplitLoad.cfg`          | `AtomicLoad <- SplitLoad`                                           | violates `NoFalseConflict`                         |
| `EngineIgnoreReceipt.cfg`      | `UseReceipt <- IgnoreReceipt`                                       | violates `OncePerWriteId`                          |
| `EngineLoadFailureGivesUp.cfg` | `LoadFailure <- LoadFailureGivesUp`                                 | violates `TruthfulUnavailable`                     |
| `EngineIgnorePrefix.cfg`       | `PrefixFence <- IgnorePrefix`, three engines                        | violates `FenceRespectsBeliefWid`                  |
| `EngineUnsentLies.cfg`         | `UnsentLands <- UnsentLies`                                         | violates `TruthfulUnavailable`                     |

`NoFalseConflict` and `TruthfulUnavailable` hold in every later state, not only when the
result is produced: a commit from a call that reported `conflict` or `unavailable` never
lands, failover included. Reached: a replay from a receipt, a failover, a conflict, an
ambiguous and an unavailable result, an unavailable after a commit was sent (the settle
path), an ok for the prefix-fenced request, and a belief that is no longer a prefix of the log.

The liveness configs run without symmetry — TLC warns that symmetry and liveness together are
unsound, and with symmetry on `Terminates` reported a behaviour that satisfies it — and under
`CONSTRAINT Bounded`, which TLC also warns about: a behaviour needing a third message in flight
is cut, not checked, so the liveness results cover up to two. `Terminates` runs with TLC's
default fingerprint set and a 24 GB heap (`liveness` in `check.sh`): the off-heap set every
other run uses dies silently under liveness checking at that size.

**Trace validation.** `EngineTraces.tla` is the real engine's events over scripted stores —
twenty-three scenarios in `src/__tests__/engine/traces.spec.ts`: clean, prefix ok, prefix
conflict (another host appended first, and over an empty stream), fence conflict, a failed load
(first round and mid-rounds), a lost reply, a duplicate's `false`, contention, a fenced `false`
that reads as conflict, an unknown outcome that ends in conflict, in `unavailable` (the head
moved, or the epoch), in `ambiguous` (the same world, a failed settle load, and after refused
rounds) and in an `ok` found at settle, five refusals, a replay across hosts (an earlier call's
landing, and a landing while this call's commit was unknown), and a failover between calls and
in flight. `pnpm traces` records them; the test fails when the file is stale. `EngineTrace.tla`
matches each observed event to the action it names, pinned to what the event carries — the
epoch and head a load saw, the round, the outcome — and lets the unobserved ones — the store
evaluating or dropping a commit, a failover, the deadline with a commit open — happen between
them; the trace is accepted when TLC consumes it with every engine done. A mutation pass
(review 6) showed what the pins are for: without the head on `loaded` an engine that ignored
its receipt and wrote twice was accepted, and without the world on `settled` swapped settle
outcomes were. A recording the model has no behaviour for is a transition the code took and
the model forbids, or a rule the model holds too strictly: the first rejection was the
model's, and three rules were relaxed since (a failover may keep everything or fail over an
empty log; a prefix fence may believe in a prefix nobody wrote). The check has controls of its
own: `EngineTracesRejected.tla` holds five hand-written runs it must refuse — an `unavailable`
in an unchanged world, an `ambiguous` after the head moved, a double write, a run left
mid-flight, a sixth round under the recorded clock's five — and `check.sh` fails if TLC
accepts one.

What it established, and the code does:

- The compare-and-set covers the epoch. A lossy failover can roll the head back to a
  byte-identical `(next, lastHash)`; a commit planned before it would otherwise land after
  the engine had reported `conflict` or `unavailable`.
- Within one epoch the length fixes the prefix, so `lastHash` is what protects a store whose
  epoch cannot be trusted — a restore from backup it did not count. The two controls fail
  different invariants: no hash breaks the chain, no epoch breaks truthfulness.
- The head and the receipt must come from one read, or a definite `conflict` can be
  reported for a writeId that landed.
- The deadline is an input, not a counter: the engine checks the clock before every round
  after the first, so `Deadline` is its own action and `MaxAttempts` only bounds the rounds.
- A prefix fence is about a read that happened earlier. `Start` first required the log to be
  exactly `next` long when the request began; the recorded `prefix-conflict` run — another
  host appends between the caller's read and its request — had no behaviour in the model until
  `Start` took the caller's belief from `hist`, the prefixes the store has held: a read before
  others appended, or before a failover replaced what was read (`NeverStaleBelief` is reached).
- An entry's identity here carries its epoch; a hash does not. `FenceRespectsBelief` is the
  model's statement and `FenceRespectsBeliefWid` the content-level one a code fence can
  actually keep or break; the `IgnorePrefix` control targets the latter, which needs three
  engines (two can only re-land the same writeId, where identity and content differ).
- `false` from a commit does not prove this call wrote nothing — a duplicated commit that
  landed returns it — and neither does a failed load. Only a receipt, or a head or epoch that
  moved without one, settles an outcome.
- A store may answer `LedgerUnavailable` ("certainly not sent") only when no copy of the
  commit — a driver's retransmit included — reached it. The model found this when `Refuse`
  was first written without that guard: a duplicate that landed, then the original refused,
  made the engine's `unavailable` false.
- The engine refines the contract's stream per epoch (`EngineRefinesLossy`), and cannot
  refine an immutable one (`EngineRefinesStrict` fails at `LossyFailover`): the contract's
  "a position holds its entry" is a promise per epoch.

Not modelled: `replay()`'s refusal (`write-id-reused`) and the `fatal` event, the limits and
the terminal exemption (`MaxLen → bounded` stands in), seals, archives and redactions (which
`Ledger.tla` carries), backoff, disposal, and the lane. Those are covered by the conformance
suite, the engine spec and the mutation checks.

## FeedSequencer.tla: the feed

An append's transaction records its batch as pending, stamped with its commit. A sequencer,
holding the partition's feed-head lock, takes the pending batches visible in a snapshot taken
after the lock and gives them the next dense positions in commit order, visible in the same
step. Readers take the smallest visible position past their cursor; a reader below the trimmed
base is told so and resumes there. Trimming is monotone in position.

| config                  | override                        | expected                        |
| ----------------------- | ------------------------------- | ------------------------------- |
| `FeedSequencer.cfg`     |                                 | pass, including `Delivered`     |
| `FeedUnlocked.cfg`      | `Locked <- Unlocked`            | violates `PositionsDense`       |
| `FeedSnapshotEarly.cfg` | `SnapshotLate <- SnapshotEarly` | violates `FeedOnce`             |
| `FeedDescending.cfg`    | `Ordered <- Descending`         | violates `FeedKeepsStreamOrder` |
| `FeedByStreamFirst.cfg` | `Ordered <- ByStreamFirst`      | violates `CausalOrder`          |
| `FeedLostBatch.cfg`     | `Consumed <- ConsumedAll`       | violates `NoLostBatch`          |
| `FeedAtCommit.cfg`      | `Numbering <- AtCommit`         | violates `NoSkippedRead`        |
| `FeedTrimByTime.cfg`    | `Trim <- TrimByTime`            | violates `NoSkippedRead`        |

Invariants: `FeedOnce`, `PositionsDense`, `FeedKeepsStreamOrder`, `OnlyCommitted`,
`CausalOrder` (an append committed after another sits after it, whatever their streams),
`NoSkippedRead`, `NoLostBatch`; liveness `Delivered`. `FeedAtCommit` is the `bigserial`
mistake: positions taken at commit become visible in any order, and a reader passes a
position whose row is not yet visible. `FeedTrimByTime` drops rows by timestamp wherever they
sit, and a reader passes a hole; trimming must move the base. `FeedByStreamFirst` is the
earlier sequencer order, which could place a later append before an earlier one across
streams. Per-stream order needs no extra machinery: an append's compare-and-set needs its
predecessor's head, so any snapshot that sees it sees its predecessor.

## FeedFailover.tla: the feed across lossy failovers

A failover truncates the feed to a prefix, records that length as the fork of the epoch that
ended, and moves the epoch on. A cursor carries its epoch; a read with a cursor from an older
epoch past the smallest fork since is told it is stale and resumes at the fork; a cursor at
or below it stays valid.

| config                    | override              | expected           |
| ------------------------- | --------------------- | ------------------ |
| `FeedFailover.cfg`        |                       | pass               |
| `FeedFailoverNoEpoch.cfg` | `Stale <- NeverStale` | violates `Covered` |

Invariants: `NoSilentDivergence` (nothing the reader delivered in the current epoch, or below
a fork, has changed under it) and `Covered` (a reader in the current epoch has delivered every
position up to its cursor with the content the feed has). Reached: a stale signal, a read
across a failover. The control is a cursor without an epoch: carried over the fork untold, it
skips the rewritten positions.

## Forward.tla: exactly-once forwarding

A forwarder reads a source feed at its cursor, appends to a target with a writeId derived
from the entry, and advances — crashing anywhere. The target's receipt for the forward is
reclaimed only once the source row it answers for is trimmed.

| config                      | override                           | expected                 |
| --------------------------- | ---------------------------------- | ------------------------ |
| `Forward.cfg`               |                                    | pass                     |
| `ForwardReclaimAnytime.cfg` | `ReclaimAllowed <- ReclaimAnytime` | violates `ForwardedOnce` |

Invariants: `ForwardedOnce`, `ForwardKeepsOrder`. Reached: a reclaim, a resume after trim.

## Retention.tla: the idempotency window as a clock

One writer sends one append and retries it within its horizon; a copy may arrive up to
`MaxDelay` after it was sent; the receipt is reclaimed `Retention` after archiving.

| config               | constants                                 | expected                                                                          |
| -------------------- | ----------------------------------------- | --------------------------------------------------------------------------------- |
| `Retention.cfg`      | `Retention = MaxDelay + RetryHorizon + 1` | pass: `AtMostOnce`                                                                |
| `RetentionShort.cfg` | `Retention = MaxDelay + RetryHorizon`     | violates `AtMostOnce`: at equality a reclaim and a last delivery share an instant |

This is DESIGN.md concern 4's inequality as a checked boundary, and it is strict: at equality a reclaim and the last possible delivery share an instant, and the writeId lands twice. Reached: a reclaim, a landing.

## WaitWake.tla: arm, then check

One waiter over `behind` (a round trip) and `wait`. A commit can land between the answer
being computed and acted on.

| config                  | override                     | expected         |
| ----------------------- | ---------------------------- | ---------------- |
| `WaitRegisterFirst.cfg` |                              | pass: `Wakes`    |
| `WaitCheckFirst.cfg`    | `Order <- CheckThenRegister` | violates `Wakes` |

The seam's `wait(cursors, signal)` registers, then checks the cursors itself (`memory.ts`),
so the engine's `behind` → `wait` sequence cannot lose the commit between them.

## StepOnLog.tla: durable steps on a stream

`tools/kernel`'s Step model (commit 5e57b4be0) with the execution record as the last entry
of a stream and every commit a fenced append at the length the host last read. Leases are
outside the log, any idle host may drive at any time, and a write can land and lose its reply.

| config                 | override                        | expected                    |
| ---------------------- | ------------------------------- | --------------------------- |
| `StepOnLog.cfg`        |                                 | pass                        |
| `StepOnLogTwoAsks.cfg` | ask-effect-ask                  | pass                        |
| `StepOnLogNoFence.cfg` | `Lands <- AlwaysLands`          | violates `EffectAtMostOnce` |
| `StepOnLogSkip.cfg`    | `Finished <- FinishedOrStarted` | violates `NeverSkipped`     |
| `StepOnLogLossy.cfg`   | `MayFail <- Fails`              | violates `EffectAtMostOnce` |

Step's `EffectAtMostOnce`, `NeverSkipped`, `AnswerAcceptedOnce` and `AnswerDurable` hold
through the fold: a lease can only save work. Reached: a completion, an effect, an answer,
`input_required`, and an orphanable step. `StepOnLogLossy` states the assumption: these
guarantees need a stream that keeps history — durability `failover`, or a reader that detects
the fork.

## Not modelled

Placement — spreading partitions across stores and handing one over — is designed (a
per-partition epoch and `fence`) and not yet modelled. The TypeScript is checked by the seam
suite, the conformance suite and the deterministic simulation in `@agentick/ledger/testing`.
