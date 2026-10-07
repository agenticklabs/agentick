---------------------------- MODULE Step ----------------------------
(* loop/step.ts + loop/asks.ts + host/lease.ts. A host claims an execution (read, then a
   conditional write that installs its lease), drives the steps from the copy of the record it
   read, and commits every change with a conditional write. Time is abstract: a lease can expire
   at any moment, so a live host can go stale mid-drive, and any host can crash at any point.
   Cas is what the conditional write compares: "revision" (the kernel), "lease" (the lease value
   only), "none". *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Hosts, Shape, Cas, MaxClaims

Kind == CASE Shape = "effect-ask-effect" -> <<"effect", "ask", "effect">>
          [] Shape = "ask-effect-ask" -> <<"ask", "effect", "ask">>
Steps == 1..Len(Kind)
AskSteps == {i \in Steps : Kind[i] = "ask"}
NoHost == "none"
NoLease == [host |-> NoHost, ep |-> 0]
Idle == {"idle", "claimDrive", "claimAnswer"}

Fresh == [lease |-> NoLease,
          steps |-> [i \in Steps |-> "none"],
          asks |-> [i \in AskSteps |-> "none"],
          status |-> "running",
          rev |-> 0]

VARIABLES rec, loc, pc, at, expired, claims, effects, answers, stale
vars == <<rec, loc, pc, at, expired, claims, effects, answers, stale>>

Init ==
  /\ rec = Fresh
  /\ loc = [h \in Hosts |-> Fresh]
  /\ pc = [h \in Hosts |-> "idle"]
  /\ at = [h \in Hosts |-> 1]
  /\ expired = FALSE
  /\ claims = 0
  /\ effects = [i \in Steps |-> 0]
  /\ answers = [i \in AskSteps |-> 0]
  /\ stale = 0

Lands(h) ==
  CASE Cas = "revision" -> rec.rev = loc[h].rev
    [] Cas = "lease" -> rec.lease = loc[h].lease
    [] OTHER -> TRUE

(* putIf: a write that lands replaces the whole record with the host's copy; one that does not
   aborts the drive (LeaseLost) and the host forgets everything. `answered` counts an accepted
   answer to that ask. A landed write over a lease the host did not read is a stale commit. *)
Commit(h, new, nextPc, nextAt, answered) ==
  IF Lands(h)
  THEN /\ rec' = [new EXCEPT !.rev = rec.rev + 1]
       /\ loc' = [loc EXCEPT ![h] = [new EXCEPT !.rev = rec.rev + 1]]
       /\ pc' = [pc EXCEPT ![h] = nextPc]
       /\ at' = [at EXCEPT ![h] = nextAt]
       /\ expired' = IF new.lease = rec.lease THEN expired ELSE FALSE
       /\ answers' = IF answered \in AskSteps THEN [answers EXCEPT ![answered] = @ + 1] ELSE answers
       /\ stale' = IF rec.lease = loc[h].lease THEN stale ELSE stale + 1
  ELSE /\ pc' = [pc EXCEPT ![h] = "idle"]
       /\ UNCHANGED <<rec, loc, at, expired, answers, stale>>

ClaimRead(h, mode) ==
  /\ pc[h] = "idle"
  /\ claims < MaxClaims
  /\ rec.lease.host \in {NoHost, h} \/ expired
  /\ IF mode = "drive" THEN rec.status = "running"
                       ELSE \E i \in AskSteps : rec.asks[i] = "pending"
  /\ loc' = [loc EXCEPT ![h] = rec]
  /\ pc' = [pc EXCEPT ![h] = IF mode = "drive" THEN "claimDrive" ELSE "claimAnswer"]
  /\ claims' = claims + 1
  /\ UNCHANGED <<rec, at, expired, effects, answers, stale>>

ClaimWrite(h) ==
  /\ pc[h] \in {"claimDrive", "claimAnswer"}
  /\ Commit(h, [loc[h] EXCEPT !.lease = [host |-> h, ep |-> claims]],
            IF pc[h] = "claimDrive" THEN "drive" ELSE "answer", 1, 0)
  /\ UNCHANGED <<claims, effects>>

Here(h) == pc[h] = "drive" /\ at[h] \in Steps

Skip(h) ==
  /\ Here(h)
  /\ loc[h].steps[at[h]] = "done"
  /\ at' = [at EXCEPT ![h] = @ + 1]
  /\ UNCHANGED <<rec, loc, pc, expired, claims, effects, answers, stale>>

\* A non-rerunnable step found in flight: the synthetic interrupted result, no effect.
Orphan(h) ==
  /\ Here(h)
  /\ Kind[at[h]] = "effect"
  /\ loc[h].steps[at[h]] = "started"
  /\ Commit(h, [loc[h] EXCEPT !.steps[at[h]] = "done"], "drive", at[h] + 1, 0)
  /\ UNCHANGED <<claims, effects>>

Begin(h) ==
  /\ Here(h)
  /\ Kind[at[h]] \in {"effect", "safe"}
  /\ \/ loc[h].steps[at[h]] \in {"none", "parked"}
     \/ Kind[at[h]] = "safe" /\ loc[h].steps[at[h]] = "started"
  /\ Commit(h, [loc[h] EXCEPT !.steps[at[h]] = "started"], "begun", at[h], 0)
  /\ UNCHANGED <<claims, effects>>

\* The side effect itself: unfenced, it happens in the world.
Effect(h) ==
  /\ pc[h] = "begun"
  /\ effects' = [effects EXCEPT ![at[h]] = @ + 1]
  /\ pc' = [pc EXCEPT ![h] = "effected"]
  /\ UNCHANGED <<rec, loc, at, expired, claims, answers, stale>>

Finish(h) ==
  /\ pc[h] = "effected"
  /\ Commit(h, [loc[h] EXCEPT !.steps[at[h]] = "done"], "drive", at[h] + 1, 0)
  /\ UNCHANGED <<claims, effects>>

\* ctx.elicit.form: raise (or re-enter) the ask and park the step, then linger.
Raise(h) ==
  /\ Here(h)
  /\ Kind[at[h]] = "ask"
  /\ loc[h].asks[at[h]] \in {"none", "pending"}
  /\ Commit(h, [loc[h] EXCEPT !.asks[at[h]] = "pending", !.steps[at[h]] = "parked"],
            "linger", at[h], 0)
  /\ UNCHANGED <<claims, effects>>

\* An answer reaches the lingering drive: committed under the drive's own lease.
LingerAnswer(h) ==
  /\ pc[h] = "linger"
  /\ loc[h].asks[at[h]] = "pending"
  /\ Commit(h, [loc[h] EXCEPT !.asks[at[h]] = "answered", !.steps[at[h]] = "done"],
            "drive", at[h] + 1, at[h])
  /\ UNCHANGED <<claims, effects>>

\* The linger ran out: park, release.
LingerExpires(h) ==
  /\ pc[h] = "linger"
  /\ LET pending == \E i \in AskSteps : loc[h].asks[i] = "pending"
     IN Commit(h, [loc[h] EXCEPT !.status = IF pending THEN "input_required" ELSE "running",
                                 !.lease = NoLease], "idle", at[h], 0)
  /\ UNCHANGED <<claims, effects>>

\* Session.Answer on a host without the drive: commit under its own claim, then release.
Answer(h) ==
  /\ pc[h] = "answer"
  /\ \E i \in AskSteps :
       /\ loc[h].asks[i] = "pending"
       /\ LET others == {j \in AskSteps \ {i} : loc[h].asks[j] = "pending"}
              status == IF loc[h].status = "input_required" /\ others = {}
                          THEN "running" ELSE loc[h].status
          IN Commit(h, [loc[h] EXCEPT !.asks[i] = "answered", !.steps[i] = "done",
                                      !.status = status, !.lease = NoLease], "idle", at[h], i)
  /\ UNCHANGED <<claims, effects>>

Complete(h) ==
  /\ pc[h] = "drive"
  /\ at[h] > Len(Kind)
  /\ Commit(h, [loc[h] EXCEPT !.status = "completed", !.lease = NoLease], "idle", at[h], 0)
  /\ UNCHANGED <<claims, effects>>

Crash(h) ==
  /\ pc[h] # "idle"
  /\ pc' = [pc EXCEPT ![h] = "idle"]
  /\ UNCHANGED <<rec, loc, at, expired, claims, effects, answers, stale>>

Expire ==
  /\ rec.lease.host # NoHost
  /\ ~expired
  /\ expired' = TRUE
  /\ UNCHANGED <<rec, loc, pc, at, claims, effects, answers, stale>>

Next ==
  \/ Expire
  \/ \E h \in Hosts :
       \/ ClaimRead(h, "drive") \/ ClaimRead(h, "answer") \/ ClaimWrite(h)
       \/ Skip(h) \/ Orphan(h) \/ Begin(h) \/ Effect(h) \/ Finish(h)
       \/ Raise(h) \/ LingerAnswer(h) \/ LingerExpires(h) \/ Answer(h)
       \/ Complete(h) \/ Crash(h)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------

TypeOK ==
  /\ pc \in [Hosts -> {"idle", "claimDrive", "claimAnswer", "drive", "begun", "effected",
                       "linger", "answer"}]
  /\ rec.status \in {"running", "input_required", "completed"}
  /\ rec.steps \in [Steps -> {"none", "started", "parked", "done"}]
  /\ rec.asks \in [AskSteps -> {"none", "pending", "answered"}]

\* A non-rerunnable effect runs at most once, across hosts, crashes and re-drives.
EffectAtMostOnce == \A i \in Steps : Kind[i] = "effect" => effects[i] <= 1

\* Never skipped: a completed execution has every step committed.
NeverSkipped == rec.status = "completed" => \A i \in Steps : rec.steps[i] = "done"

\* At most one host's write can land at any moment: the lease holder's.
OneWriter == Cardinality({h \in Hosts : pc[h] \notin Idle /\ Lands(h)}) <= 1

\* No write lands from a host whose lease was replaced after it read.
StaleCommitsRejected == stale = 0

\* An ask accepts one answer, and an accepted answer is never lost.
AnswerAcceptedOnce == \A i \in AskSteps : answers[i] <= 1
AnswerDurable == \A i \in AskSteps : answers[i] > 0 => rec.asks[i] = "answered"

=============================================================================
