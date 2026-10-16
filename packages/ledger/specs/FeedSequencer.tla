---------------------------- MODULE FeedSequencer ----------------------------
(* The feed of one partition, as a durable store builds it (the Postgres layout in the
   README). An append's transaction records its batch as pending with the stamp of its
   commit; its stream's next append can only commit after it, because that append's
   compare-and-set needs this one's head. A sequencer, holding the partition's feed-head
   lock, takes the pending batches visible in a snapshot taken after the lock, gives them the
   next dense positions in commit order, and commits: a position becomes visible in the same
   step it is allocated. Readers take the smallest visible position past their cursor, and a
   reader below the trimmed base is told so and resumes at the base. Trimming is monotone in
   position. Several sequencers run at once, and so may a reader helping out.

   Controls (see the .cfg files):
     Locked       <- Unlocked          no feed-head lock                     -> PositionsDense
     SnapshotLate <- SnapshotEarly     snapshot before the lock              -> FeedOnce
     Ordered      <- Descending        snapshot numbered in reverse          -> FeedKeepsStreamOrder
     Ordered      <- ByStreamFirst     snapshot numbered by (stream, first)  -> CausalOrder
     Consumed     <- ConsumedAll       delete every pending row              -> NoLostBatch
     Numbering    <- AtCommit          positions from a sequence at commit,
                                       published later, in any order        -> NoSkippedRead
     Trim         <- TrimByTime        drop rows by timestamp, not position  -> NoSkippedRead *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Streams, Batches, Sequencers

VARIABLES
  committed, \* stream -> batches committed: 1..committed[s] (the head)
  stamp,     \* commits so far: the stamp of the next commit
  pending,   \* set of [s, b, at] committed but not yet sequenced
  feed,      \* position -> [s, b, at], for every allocated position
  visible,   \* the allocated positions a reader can see
  base,      \* positions at or below this are trimmed
  lock,      \* the sequencer holding the feed-head lock, or "none"
  phase,     \* sequencer -> "idle" | "snap" | "locked"
  snap,      \* sequencer -> the pending set its snapshot saw
  cursor,    \* the reader's last position read, 0 before any
  seen       \* the reader's delivered rows, in order
vars == <<committed, stamp, pending, feed, visible, base, lock, phase, snap, cursor, seen>>

NoLock == "none"
Allocated == Cardinality(DOMAIN feed)
Sequenced == {feed[p] : p \in DOMAIN feed}
Row(s, b, at) == [s |-> s, b |-> b, at |-> at]
Perm(set) == {seq \in [1..Cardinality(set) -> set] : \A i, j \in 1..Len(seq) : i # j => seq[i] # seq[j]}
ByStamp(set) == CHOOSE seq \in Perm(set) : \A i \in 1..(Len(seq) - 1) : seq[i].at < seq[i + 1].at

-----------------------------------------------------------------------------
\* What the controls replace.

\* Take the feed-head lock before anything else.
Locked == TRUE
Unlocked == FALSE

\* Read the pending set in a snapshot taken after the lock.
SnapshotLate == TRUE
SnapshotEarly == FALSE

\* Number the snapshot in commit order.
Ordered(set) == ByStamp(set)

\* Defect: number it in reverse.
Descending(set) ==
  CHOOSE seq \in Perm(set) : \A i \in 1..(Len(seq) - 1) : seq[i].at > seq[i + 1].at

\* Defect: number it by (stream, first), which can place a later append before an earlier one.
ByStreamFirst(set) ==
  CHOOSE seq \in Perm(set) :
    \A i \in 1..(Len(seq) - 1) :
      seq[i].s < seq[i + 1].s \/ (seq[i].s = seq[i + 1].s /\ seq[i].b < seq[i + 1].b)

\* The pending rows a sequencer deletes: those its snapshot numbered.
Consumed(q) == snap[q]

\* Defect: DELETE FROM feed_pending WHERE partition = $1, rows committed after the snapshot included.
ConsumedAll(q) == pending

\* Positions are allocated and made visible by the sequencer, in one step, under the lock.
Numbering == "sequencer"

\* Defect: a `bigserial` position taken at commit, the row visible when its transaction ends.
AtCommit == "at-commit"

\* Retention removes a prefix: the base moves up.
Trim(b) == base' = b /\ visible' = visible \ (1..b)

\* Defect: retention drops whichever rows have an old timestamp, wherever they are.
TrimByTime(b) == base' = base /\ visible' = visible \ {b}

-----------------------------------------------------------------------------

Init ==
  /\ committed = [s \in Streams |-> 0]
  /\ stamp = 1
  /\ pending = {}
  /\ feed = <<>>
  /\ visible = {}
  /\ base = 0
  /\ lock = NoLock
  /\ phase = [q \in Sequencers |-> "idle"]
  /\ snap = [q \in Sequencers |-> {}]
  /\ cursor = 0
  /\ seen = <<>>

\* An append commits its entries, its head and its pending row in one transaction, stamped.
\* With AtCommit it also takes the next position, invisible until Publish.
Commit(s) ==
  /\ committed[s] < Batches
  /\ committed' = [committed EXCEPT ![s] = @ + 1]
  /\ stamp' = stamp + 1
  /\ IF Numbering = AtCommit
     THEN /\ feed' = Append(feed, Row(s, committed[s] + 1, stamp))
          /\ UNCHANGED pending
     ELSE /\ pending' = pending \cup {Row(s, committed[s] + 1, stamp)}
          /\ UNCHANGED feed
  /\ UNCHANGED <<visible, base, lock, phase, snap, cursor, seen>>

\* AtCommit: the transaction that took a position ends, in any order.
Publish ==
  /\ Numbering = AtCommit
  /\ \E p \in DOMAIN feed \ visible : p > base /\ visible' = visible \cup {p}
  /\ UNCHANGED <<committed, stamp, pending, feed, base, lock, phase, snap, cursor, seen>>

\* SnapshotEarly reads the pending set first, then locks; SnapshotLate locks first.
Begin(q) ==
  /\ Numbering = "sequencer"
  /\ phase[q] = "idle"
  /\ IF SnapshotLate
     THEN /\ Locked => lock = NoLock
          /\ lock' = IF Locked THEN q ELSE lock
          /\ snap' = [snap EXCEPT ![q] = pending]
          /\ phase' = [phase EXCEPT ![q] = "locked"]
     ELSE /\ snap' = [snap EXCEPT ![q] = pending]
          /\ phase' = [phase EXCEPT ![q] = "snap"]
          /\ UNCHANGED lock
  /\ UNCHANGED <<committed, stamp, pending, feed, visible, base, cursor, seen>>

Lock(q) ==
  /\ phase[q] = "snap"
  /\ Locked => lock = NoLock
  /\ lock' = IF Locked THEN q ELSE lock
  /\ phase' = [phase EXCEPT ![q] = "locked"]
  /\ UNCHANGED <<committed, stamp, pending, feed, visible, base, snap, cursor, seen>>

\* Positions next .. next + n - 1 allocated and visible, the pending rows deleted, the lock
\* released: one commit.
Sequence(q) ==
  /\ phase[q] = "locked"
  /\ LET added == Ordered(snap[q]) IN
     /\ feed' = feed \o added
     /\ visible' = visible \cup {Len(feed) + i : i \in 1..Len(added)}
  /\ pending' = pending \ Consumed(q)
  /\ lock' = IF lock = q THEN NoLock ELSE lock
  /\ phase' = [phase EXCEPT ![q] = "idle"]
  /\ snap' = [snap EXCEPT ![q] = {}]
  /\ UNCHANGED <<committed, stamp, base, cursor, seen>>

\* Retention: some sequenced position becomes the base.
Retain ==
  /\ \E b \in (base + 1)..Len(feed) : b \in visible /\ Trim(b)
  /\ UNCHANGED <<committed, stamp, pending, feed, lock, phase, snap, cursor, seen>>

\* The smallest visible position past the cursor; a cursor below the base is told so and
\* resumes at the base (`trimmed`).
Read ==
  /\ IF cursor < base
     THEN cursor' = base /\ UNCHANGED seen
     ELSE \E p \in visible :
            /\ p > cursor
            /\ \A other \in visible : other > cursor => p <= other
            /\ seen' = Append(seen, feed[p])
            /\ cursor' = p
  /\ UNCHANGED <<committed, stamp, pending, feed, visible, base, lock, phase, snap>>

Next ==
  \/ \E s \in Streams : Commit(s)
  \/ Publish
  \/ \E q \in Sequencers : Begin(q) \/ Lock(q) \/ Sequence(q)
  \/ Retain
  \/ Read

Spec == Init /\ [][Next]_vars

\* Sequencers run, the reader reads: every committed batch is eventually delivered or trimmed.
FairSpec == Spec /\ \A q \in Sequencers : WF_vars(Begin(q) \/ Lock(q) \/ Sequence(q)) /\ WF_vars(Read)

-----------------------------------------------------------------------------

\* Each batch is in the feed at most once: positions are dense and never duplicated.
FeedOnce == \A i, j \in DOMAIN feed : i # j => feed[i] # feed[j]
PositionsDense == Allocated = Cardinality(Sequenced)

\* Only committed batches are sequenced, and each stream's batches in order.
FeedKeepsStreamOrder ==
  \A i, j \in DOMAIN feed : i < j /\ feed[i].s = feed[j].s => feed[i].b < feed[j].b
OnlyCommitted == \A r \in Sequenced : r.b <= committed[r.s]

\* An append committed after another sits after it, whatever their streams (DESIGN.md concern 3).
CausalOrder == \A i, j \in DOMAIN feed : i < j => feed[i].at < feed[j].at

\* The reader never passes a retained position it has not delivered.
NoSkippedRead ==
  \A p \in DOMAIN feed : p > base /\ p <= cursor => \E i \in 1..Len(seen) : seen[i] = feed[p]

\* Every committed batch is pending or sequenced: none is lost.
NoLostBatch == \A s \in Streams : \A b \in 1..committed[s] : \E r \in pending \cup Sequenced : r.s = s /\ r.b = b

\* Every committed batch reaches the reader, or is trimmed before it could.
Delivered ==
  <>[](\A s \in Streams : \A b \in 1..committed[s] :
         \/ \E i \in 1..Len(seen) : seen[i].s = s /\ seen[i].b = b
         \/ \E p \in 1..base : feed[p].s = s /\ feed[p].b = b)

=============================================================================
