---------------------------- MODULE Retention ----------------------------
(* The idempotency window as a clock inequality (DESIGN.md concern 4). One writer sends one
   append and retries it, verbatim, for up to RetryHorizon after first sending; a copy may be
   delivered any time up to MaxDelay after it was sent. The append lands once and is archived
   at once; its receipt is reclaimed Retention after archiving. The writeId lands at most once
   iff Retention > MaxDelay + RetryHorizon: at equality a reclaim and the last possible
   delivery share an instant.

   Control: the inequality violated (Retention too short) -> AtMostOnce *)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS MaxDelay, RetryHorizon, Retention, MaxTime

VARIABLES
  now,        \* the clock
  firstSent,  \* when the writer first sent, or -1
  copies,     \* set of send times of copies in flight
  landings,   \* number of times the writeId landed
  archivedAt, \* when the landed append was archived, or -1
  receipt     \* whether the receipt exists
vars == <<now, firstSent, copies, landings, archivedAt, receipt>>

Init ==
  /\ now = 0 /\ firstSent = -1 /\ copies = {} /\ landings = 0 /\ archivedAt = -1 /\ receipt = FALSE

Tick ==
  /\ now < MaxTime
  /\ now' = now + 1
  /\ UNCHANGED <<firstSent, copies, landings, archivedAt, receipt>>

\* The writer sends, or retries within its horizon.
Send ==
  /\ firstSent = -1 \/ now - firstSent <= RetryHorizon
  /\ firstSent' = IF firstSent = -1 THEN now ELSE firstSent
  /\ copies' = copies \cup {now}
  /\ UNCHANGED <<now, landings, archivedAt, receipt>>

\* A copy arrives within MaxDelay of being sent. A receipt replays it; otherwise it lands and
\* is archived.
Deliver ==
  /\ \E sent \in copies :
       /\ now - sent <= MaxDelay
       /\ copies' = copies \ {sent}
       /\ IF receipt
          THEN UNCHANGED <<landings, archivedAt, receipt>>
          ELSE /\ landings' = landings + 1
               /\ archivedAt' = now
               /\ receipt' = TRUE
  /\ UNCHANGED <<now, firstSent>>

Drop ==
  /\ \E sent \in copies : copies' = copies \ {sent}
  /\ UNCHANGED <<now, firstSent, landings, archivedAt, receipt>>

\* Retention has passed since archiving: the receipt goes.
Reclaim ==
  /\ receipt /\ now - archivedAt >= Retention
  /\ receipt' = FALSE
  /\ UNCHANGED <<now, firstSent, copies, landings, archivedAt>>

Next == Tick \/ Send \/ Deliver \/ Drop \/ Reclaim

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------

AtMostOnce == landings <= 1

NeverReclaimed == receipt \/ landings = 0
NeverLanded == landings = 0

=============================================================================
