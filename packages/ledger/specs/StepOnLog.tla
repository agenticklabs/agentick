---------------------------- MODULE StepOnLog ----------------------------
(* tools/kernel's Step.tla (5e57b4be0), with the execution record replaced by a ledger
   stream: the record is the last entry, and every commit is a fenced append at the length
   the host last read. Leases are gone from the log. Any idle host may read and drive at any
   moment, so this is Step with an adversarial scheduler, and a lease can only save work.
   A write may land and lose its reply; the host then knows nothing and starts over (the
   contract's LedgerAmbiguous rule). Hosts may crash at any point.

   The guarantees assume the stream never loses history: durability `failover`, or a reader
   that detects the fork. `MayFail <- Fails` shows what one lossy failover does to them.

   Controls:
     Lands    <- AlwaysLands         no fence                        -> EffectAtMostOnce
     Finished <- FinishedOrStarted   a started step skipped as done  -> NeverSkipped
     MayFail  <- Fails               one lossy failover              -> EffectAtMostOnce *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Hosts, Shape, MaxReads

Kind == CASE Shape = "effect-ask-effect" -> <<"effect", "ask", "effect">>
          [] Shape = "ask-effect-ask" -> <<"ask", "effect", "ask">>
Steps == 1..Len(Kind)
AskSteps == {i \in Steps : Kind[i] = "ask"}

Fresh == [steps |-> [i \in Steps |-> "none"],
          asks |-> [i \in AskSteps |-> "none"],
          status |-> "running"]

VARIABLES
  log,  \* Seq of records: the stream
  loc, len, pc, at, reads, effects, answers, failed
vars == <<log, loc, len, pc, at, reads, effects, answers, failed>>

Rec == IF log = <<>> THEN Fresh ELSE log[Len(log)]

Init ==
  /\ log = <<>>
  /\ loc = [h \in Hosts |-> Fresh]
  /\ len = [h \in Hosts |-> 0]
  /\ pc = [h \in Hosts |-> "idle"]
  /\ at = [h \in Hosts |-> 1]
  /\ reads = 0
  /\ effects = [i \in Steps |-> 0]
  /\ answers = [i \in AskSteps |-> 0]
  /\ failed = FALSE

-----------------------------------------------------------------------------
\* What the controls replace.

\* The fence: the append lands only at the length the host read.
Lands(h) == len[h] = Len(log)

\* Defect: no fence.
AlwaysLands(h) == TRUE

\* What Skip treats as finished.
Finished(st) == st = "done"

\* Defect: a step found started is skipped as if done.
FinishedOrStarted(st) == st \in {"done", "started"}

\* Whether the stream can lose history.
MayFail == FALSE
Fails == TRUE

-----------------------------------------------------------------------------

Accept(answered) ==
  answers' = IF answered \in AskSteps THEN [answers EXCEPT ![answered] = @ + 1] ELSE answers

(* append(stream, { expect: { next: len[h] }, entries: [new] }). Three outcomes: ok; landed
   with the reply lost (ambiguous: the host forgets everything); or not landed (conflict, or
   the request was lost: the host forgets everything either way). *)
Commit(h, new, nextPc, nextAt, answered) ==
  \/ /\ Lands(h)
     /\ log' = Append(log, new)
     /\ loc' = [loc EXCEPT ![h] = new]
     /\ len' = [len EXCEPT ![h] = Len(log) + 1]
     /\ pc' = [pc EXCEPT ![h] = nextPc]
     /\ at' = [at EXCEPT ![h] = nextAt]
     /\ Accept(answered)
  \/ /\ Lands(h)
     /\ log' = Append(log, new)
     /\ pc' = [pc EXCEPT ![h] = "idle"]
     /\ Accept(answered)
     /\ UNCHANGED <<loc, len, at>>
  \/ /\ pc' = [pc EXCEPT ![h] = "idle"]
     /\ UNCHANGED <<log, loc, len, at, answers>>

ClaimRead(h, mode) ==
  /\ pc[h] = "idle"
  /\ reads < MaxReads
  /\ IF mode = "drive" THEN Rec.status = "running"
                       ELSE \E i \in AskSteps : Rec.asks[i] = "pending"
  /\ loc' = [loc EXCEPT ![h] = Rec]
  /\ len' = [len EXCEPT ![h] = Len(log)]
  /\ at' = [at EXCEPT ![h] = 1]
  /\ pc' = [pc EXCEPT ![h] = IF mode = "drive" THEN "drive" ELSE "answer"]
  /\ reads' = reads + 1
  /\ UNCHANGED <<log, effects, answers>>

Here(h) == pc[h] = "drive" /\ at[h] \in Steps

Skip(h) ==
  /\ Here(h)
  /\ Finished(loc[h].steps[at[h]])
  /\ at' = [at EXCEPT ![h] = @ + 1]
  /\ UNCHANGED <<log, loc, len, pc, reads, effects, answers>>

\* A non-rerunnable step found in flight: the synthetic interrupted result, no effect.
Orphan(h) ==
  /\ Here(h)
  /\ Kind[at[h]] = "effect"
  /\ loc[h].steps[at[h]] = "started"
  /\ Commit(h, [loc[h] EXCEPT !.steps[at[h]] = "done"], "drive", at[h] + 1, 0)
  /\ UNCHANGED <<reads, effects>>

Begin(h) ==
  /\ Here(h)
  /\ Kind[at[h]] = "effect"
  /\ loc[h].steps[at[h]] \in {"none", "parked"}
  /\ Commit(h, [loc[h] EXCEPT !.steps[at[h]] = "started"], "begun", at[h], 0)
  /\ UNCHANGED <<reads, effects>>

\* The side effect itself: unfenced, it happens in the world. Only after an ok for Begin.
Effect(h) ==
  /\ pc[h] = "begun"
  /\ effects' = [effects EXCEPT ![at[h]] = @ + 1]
  /\ pc' = [pc EXCEPT ![h] = "effected"]
  /\ UNCHANGED <<log, loc, len, at, reads, answers>>

Finish(h) ==
  /\ pc[h] = "effected"
  /\ Commit(h, [loc[h] EXCEPT !.steps[at[h]] = "done"], "drive", at[h] + 1, 0)
  /\ UNCHANGED <<reads, effects>>

Raise(h) ==
  /\ Here(h)
  /\ Kind[at[h]] = "ask"
  /\ loc[h].asks[at[h]] \in {"none", "pending"}
  /\ Commit(h, [loc[h] EXCEPT !.asks[at[h]] = "pending", !.steps[at[h]] = "parked"],
            "linger", at[h], 0)
  /\ UNCHANGED <<reads, effects>>

LingerAnswer(h) ==
  /\ pc[h] = "linger"
  /\ loc[h].asks[at[h]] = "pending"
  /\ Commit(h, [loc[h] EXCEPT !.asks[at[h]] = "answered", !.steps[at[h]] = "done"],
            "drive", at[h] + 1, at[h])
  /\ UNCHANGED <<reads, effects>>

LingerExpires(h) ==
  /\ pc[h] = "linger"
  /\ LET pending == \E i \in AskSteps : loc[h].asks[i] = "pending"
     IN Commit(h, [loc[h] EXCEPT !.status = IF pending THEN "input_required" ELSE "running"],
               "idle", at[h], 0)
  /\ UNCHANGED <<reads, effects>>

Answer(h) ==
  /\ pc[h] = "answer"
  /\ \E i \in AskSteps :
       /\ loc[h].asks[i] = "pending"
       /\ LET others == {j \in AskSteps \ {i} : loc[h].asks[j] = "pending"}
              status == IF loc[h].status = "input_required" /\ others = {}
                          THEN "running" ELSE loc[h].status
          IN Commit(h, [loc[h] EXCEPT !.asks[i] = "answered", !.steps[i] = "done",
                                      !.status = status], "idle", at[h], i)
  /\ UNCHANGED <<reads, effects>>

Complete(h) ==
  /\ pc[h] = "drive"
  /\ at[h] > Len(Kind)
  /\ Commit(h, [loc[h] EXCEPT !.status = "completed"], "idle", at[h], 0)
  /\ UNCHANGED <<reads, effects>>

Crash(h) ==
  /\ pc[h] # "idle"
  /\ pc' = [pc EXCEPT ![h] = "idle"]
  /\ UNCHANGED <<log, loc, len, at, reads, effects, answers>>

\* One lossy failover: a suffix of the stream is gone.
LossyFailover ==
  /\ MayFail /\ ~failed /\ log # <<>>
  /\ \E k \in 0..(Len(log) - 1) : log' = SubSeq(log, 1, k)
  /\ failed' = TRUE
  /\ UNCHANGED <<loc, len, pc, at, reads, effects, answers>>

HostStep(h) ==
  \/ ClaimRead(h, "drive") \/ ClaimRead(h, "answer")
  \/ Skip(h) \/ Orphan(h) \/ Begin(h) \/ Effect(h) \/ Finish(h)
  \/ Raise(h) \/ LingerAnswer(h) \/ LingerExpires(h) \/ Answer(h)
  \/ Complete(h) \/ Crash(h)

Next ==
  \/ LossyFailover
  \/ (\E h \in Hosts : HostStep(h)) /\ UNCHANGED failed

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------

TypeOK ==
  /\ pc \in [Hosts -> {"idle", "drive", "begun", "effected", "linger", "answer"}]
  /\ Rec.status \in {"running", "input_required", "completed"}

\* Step's invariants, read through the fold.
EffectAtMostOnce == \A i \in Steps : Kind[i] = "effect" => effects[i] <= 1
NeverSkipped == Rec.status = "completed" => \A i \in Steps : Rec.steps[i] = "done"
AnswerAcceptedOnce == \A i \in AskSteps : answers[i] <= 1
AnswerDurable == \A i \in AskSteps : answers[i] > 0 => Rec.asks[i] = "answered"

-----------------------------------------------------------------------------
\* Reachability: each must be violated.

NeverCompleted == Rec.status # "completed"
NeverEffected == \A i \in Steps : effects[i] = 0
NeverAnswered == \A i \in AskSteps : answers[i] = 0
NeverInputRequired == Rec.status # "input_required"
NeverOrphanable == ~\E h \in Hosts : Here(h) /\ Kind[at[h]] = "effect" /\ loc[h].steps[at[h]] = "started"

=============================================================================
