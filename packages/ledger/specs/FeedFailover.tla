---------------------------- MODULE FeedFailover ----------------------------
(* One partition's feed across lossy failovers, and a reader holding a cursor through them
   (DESIGN.md concerns 1 and 10). A failover truncates the feed to some prefix, records that
   length as the fork of the epoch that ended, and moves the epoch on. A cursor carries the
   epoch it was issued in. A read with a cursor from an older epoch past the smallest fork
   since is told the cursor is stale and resumes at that fork; a cursor at or below it stays
   valid, because the prefix below a fork is the same in every later epoch.

   Controls:
     Stale <- NeverStale    cursors carry no epoch; a read never checks   -> NoSilentDivergence *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS MaxCommits, MaxFailovers

VARIABLES
  feed,     \* Seq of entry ids, in position order
  epoch,    \* the partition's epoch
  forks,    \* epoch -> the feed length that survived its end
  nextId,   \* the next entry id
  cursor,   \* [ep, pos]: the reader's cursor
  seen,     \* set of [pos, id, ep]: what the reader delivered, and the epoch it read it in
  staleAt   \* the number of stale signals the reader received
vars == <<feed, epoch, forks, nextId, cursor, seen, staleAt>>

Min(set) == CHOOSE x \in set : \A y \in set : x <= y
ForkSince(ep) == Min({forks[e] : e \in ep..(epoch - 1)})

-----------------------------------------------------------------------------
\* What the control replaces.

\* A cursor from an older epoch, past the smallest fork since, is stale.
Stale(c) == c.ep < epoch /\ c.pos > ForkSince(c.ep)

\* Defect: cursors are positions only.
NeverStale(c) == FALSE

-----------------------------------------------------------------------------

Init ==
  /\ feed = <<>>
  /\ epoch = 0
  /\ forks = [e \in 0..MaxFailovers |-> 0]
  /\ nextId = 1
  /\ cursor = [ep |-> 0, pos |-> 0]
  /\ seen = {}
  /\ staleAt = 0

Commit ==
  /\ nextId <= MaxCommits
  /\ feed' = Append(feed, nextId)
  /\ nextId' = nextId + 1
  /\ UNCHANGED <<epoch, forks, cursor, seen, staleAt>>

Failover ==
  /\ epoch < MaxFailovers
  /\ \E keep \in 0..Len(feed) :
       /\ feed' = SubSeq(feed, 1, keep)
       /\ forks' = [forks EXCEPT ![epoch] = keep]
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<nextId, cursor, seen, staleAt>>

\* Told the cursor is stale: resume at the fork, in the current epoch.
Resume ==
  /\ Stale(cursor)
  /\ cursor' = [ep |-> epoch, pos |-> ForkSince(cursor.ep)]
  /\ staleAt' = staleAt + 1
  /\ UNCHANGED <<feed, epoch, forks, nextId, seen>>

\* The next position, when the cursor is not stale. A cursor from an older epoch at or below
\* the fork reads on in the current epoch.
Read ==
  /\ ~Stale(cursor)
  /\ cursor.pos < Len(feed)
  /\ LET p == cursor.pos + 1 IN
     /\ seen' = seen \cup {[pos |-> p, id |-> feed[p], ep |-> epoch]}
     /\ cursor' = [ep |-> epoch, pos |-> p]
  /\ UNCHANGED <<feed, epoch, forks, nextId, staleAt>>

Next == Commit \/ Failover \/ Resume \/ Read

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------

\* Nothing the reader delivered in the current epoch has changed under it; nothing it
\* delivered in an older epoch at or below that epoch's fork has either.
NoSilentDivergence ==
  \A x \in seen :
    (x.ep = epoch \/ x.pos <= ForkSince(x.ep)) =>
      x.pos <= Len(feed) /\ feed[x.pos] = x.id

\* A reader in the current epoch has delivered every position up to its cursor, with the
\* content the feed has: a cursor carried over a fork without being told skips the rewritten
\* positions.
Covered ==
  cursor.ep = epoch =>
    \A p \in 1..cursor.pos : \E x \in seen : x.pos = p /\ x.id = feed[p]

-----------------------------------------------------------------------------
\* Reachability: each must be violated.

NeverStale_ == staleAt = 0
NeverReadAcrossFailover == \A x \in seen : x.ep = 0

=============================================================================
