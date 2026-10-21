---------------------------- MODULE Forward ----------------------------
(* Exactly-once forwarding from one stream's feed to another stream (DESIGN.md concern 9). A
   forwarder reads the source feed at its cursor, appends the entry to the target with a
   writeId derived from the entry's identity, and advances its cursor — crashing anywhere. The
   target keeps a receipt per append until it is reclaimed; the source feed is trimmed by
   retention. The forward is made once as long as the receipt outlives the feed row that could
   cause its re-delivery.

   Control:
     ReclaimAllowed <- ReclaimAnytime    receipts reclaimed before the feed row is trimmed -> ForwardedOnce *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS MaxEntries

VARIABLES
  source,   \* Seq of entry ids committed to the source
  trimmed,  \* source positions at or below this are gone from the feed
  target,   \* Seq of entry ids forwarded to the target
  receipts, \* ids whose forward still has a receipt on the target
  cursor,   \* the forwarder's next source position to read, 1-based
  nextId
vars == <<source, trimmed, target, receipts, cursor, nextId>>

-----------------------------------------------------------------------------
\* What the control replaces.

\* A receipt is reclaimed only once the source row it answers for is trimmed.
ReclaimAllowed(id) == \E p \in 1..trimmed : source[p] = id

\* Defect: reclaim whenever retention says so, trimming aside.
ReclaimAnytime(id) == TRUE

-----------------------------------------------------------------------------

Init ==
  /\ source = <<>> /\ trimmed = 0 /\ target = <<>> /\ receipts = {} /\ cursor = 1 /\ nextId = 1

Commit ==
  /\ nextId <= MaxEntries
  /\ source' = Append(source, nextId)
  /\ nextId' = nextId + 1
  /\ UNCHANGED <<trimmed, target, receipts, cursor>>

Trim ==
  /\ trimmed < Len(source)
  /\ trimmed' = trimmed + 1
  /\ UNCHANGED <<source, target, receipts, cursor, nextId>>

\* The forward lands (or replays by its receipt); the cursor may or may not advance — a crash
\* between the two is the Advance that never comes.
Land ==
  /\ cursor <= Len(source) /\ cursor > trimmed
  /\ LET id == source[cursor] IN
     IF id \in receipts
     THEN UNCHANGED <<target, receipts>>
     ELSE target' = Append(target, id) /\ receipts' = receipts \cup {id}
  /\ UNCHANGED <<source, trimmed, cursor, nextId>>

Advance ==
  /\ cursor <= Len(source) /\ cursor > trimmed
  /\ source[cursor] \in receipts
  /\ cursor' = cursor + 1
  /\ UNCHANGED <<source, trimmed, target, receipts, nextId>>

\* A forwarder below the trim is told so and resumes at the base.
Resume ==
  /\ cursor <= trimmed
  /\ cursor' = trimmed + 1
  /\ UNCHANGED <<source, trimmed, target, receipts, nextId>>

Reclaim ==
  /\ \E id \in receipts : ReclaimAllowed(id) /\ receipts' = receipts \ {id}
  /\ UNCHANGED <<source, trimmed, target, cursor, nextId>>

Next == Commit \/ Trim \/ Land \/ Advance \/ Resume \/ Reclaim

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------

\* Each source entry is forwarded at most once.
ForwardedOnce == \A i, j \in DOMAIN target : i # j => target[i] # target[j]

\* Forwards keep source order.
ForwardKeepsOrder == \A i, j \in DOMAIN target : i < j => target[i] < target[j]

-----------------------------------------------------------------------------
NeverReclaimed == receipts = {id \in 1..(nextId - 1) : \E i \in DOMAIN target : target[i] = id}
NeverResumed == cursor > trimmed \/ cursor = 1

=============================================================================
