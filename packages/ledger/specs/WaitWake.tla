---------------------------- MODULE WaitWake ----------------------------
(* ledger.wait over a store's `behind` and `wait`, one partition, one waiter (DESIGN.md
   concern 6). `behind` is a round trip: its answer is computed at one moment and acted on
   later. Commits happen at any time. The store's `wait` arms a waiter that a later commit
   wakes, then checks the cursors itself.

   Order <- RegisterThenCheck: the seam's protocol (store.ts `wait`): arm, then check.
   Order <- CheckThenRegister: check, then arm — the lost wakeup (control). *)
EXTENDS Naturals

CONSTANTS Commits

VARIABLES feed, pc, answer, registered, signalled
vars == <<feed, pc, answer, registered, signalled>>

RegisterThenCheck == "register-first"
CheckThenRegister == "check-first"
Order == RegisterThenCheck

Init == feed = 0 /\ pc = "start" /\ answer = FALSE /\ registered = FALSE /\ signalled = FALSE

\* Check first: the store computes behind() now; the engine sees the answer in a later step.
Ask ==
  /\ pc = "start" /\ Order = CheckThenRegister
  /\ answer' = (feed > 0) /\ pc' = "asked"
  /\ UNCHANGED <<feed, registered, signalled>>
Act ==
  /\ pc = "asked" /\ Order = CheckThenRegister
  /\ IF answer THEN pc' = "woken" ELSE pc' = "register"
  /\ UNCHANGED <<feed, answer, registered, signalled>>
Register ==
  /\ pc = "register" /\ Order = CheckThenRegister
  /\ registered' = TRUE /\ pc' = "sleeping"
  /\ UNCHANGED <<feed, answer, signalled>>

\* Arm first, then check, then sleep on the already-armed waiter.
RegisterFirst ==
  /\ pc = "start" /\ Order = RegisterThenCheck
  /\ registered' = TRUE /\ pc' = "registered"
  /\ UNCHANGED <<feed, answer, signalled>>
AskAfter ==
  /\ pc = "registered" /\ Order = RegisterThenCheck
  /\ answer' = (feed > 0) /\ pc' = "asked2"
  /\ UNCHANGED <<feed, registered, signalled>>
ActAfter ==
  /\ pc = "asked2"
  /\ IF answer THEN pc' = "woken" ELSE pc' = "sleeping"
  /\ UNCHANGED <<feed, answer, registered, signalled>>

\* A commit wakes the registered waiter; the engine, once woken, goes round again.
Commit ==
  /\ feed < Commits
  /\ feed' = feed + 1
  /\ signalled' = (signalled \/ registered)
  /\ UNCHANGED <<pc, answer, registered>>

Woken ==
  /\ pc = "sleeping" /\ signalled
  /\ pc' = "start" /\ registered' = FALSE /\ signalled' = FALSE
  /\ UNCHANGED <<feed, answer>>

Engine == Ask \/ Act \/ Register \/ RegisterFirst \/ AskAfter \/ ActAfter \/ Woken
Next == Engine \/ Commit
Spec == Init /\ [][Next]_vars /\ WF_vars(Engine) /\ WF_vars(Commit)

\* Once the feed has an entry past the cursor, wait returns.
Wakes == (feed > 0) ~> (pc = "woken")
=============================================================================
