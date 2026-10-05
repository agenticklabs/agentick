---------------------------- MODULE Owner ----------------------------
(* runtime/owner.ts: Close = abort subtree -> wait in-flight (or abandon after grace)
   -> close children -> release resources. A second Close joins the first. *)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Shape, MaxInFlight, WaitForWork, FiniteGrace

Owners == 1..3
None == 0
Parent == IF Shape = "chain"
            THEN (1 :> None @@ 2 :> 1 @@ 3 :> 2)
            ELSE (1 :> None @@ 2 :> 1 @@ 3 :> 1)

Phases == {"unborn", "open", "waiting", "closingChildren", "releasing", "released"}
Closing == {"waiting", "closingChildren", "releasing"}

RECURSIVE Ancestors(_)
Ancestors(o) == IF Parent[o] = None THEN {} ELSE {Parent[o]} \cup Ancestors(Parent[o])
Children(o) == {c \in Owners : Parent[c] = o}
Subtree(o) == {o} \cup {d \in Owners : o \in Ancestors(d)}
Root == CHOOSE o \in Owners : Parent[o] = None

VARIABLES phase, aborted, inflight, abandoned, resource
vars == <<phase, aborted, inflight, abandoned, resource>>

TypeOK ==
  /\ phase \in [Owners -> Phases]
  /\ aborted \in [Owners -> BOOLEAN]
  /\ inflight \in [Owners -> 0..MaxInFlight]
  /\ abandoned \in [Owners -> 0..MaxInFlight]
  /\ resource \in [Owners -> {"none", "held", "released"}]

Init ==
  /\ phase = [o \in Owners |-> IF o = Root THEN "open" ELSE "unborn"]
  /\ aborted = [o \in Owners |-> FALSE]
  /\ inflight = [o \in Owners |-> 0]
  /\ abandoned = [o \in Owners |-> 0]
  /\ resource = [o \in Owners |-> "none"]

\* owner.child(label): refused once the parent's signal is aborted.
CreateChild(c) ==
  /\ phase[c] = "unborn"
  /\ phase[Parent[c]] = "open"
  /\ ~aborted[Parent[c]]
  /\ phase' = [phase EXCEPT ![c] = "open"]
  /\ UNCHANGED <<aborted, inflight, abandoned, resource>>

\* owner.use(resource): refused once the stack is disposing.
Acquire(o) ==
  /\ phase[o] \in {"open", "waiting"}
  /\ resource[o] = "none"
  /\ resource' = [resource EXCEPT ![o] = "held"]
  /\ UNCHANGED <<phase, aborted, inflight, abandoned>>

\* owner.run(fn): refused once the signal is aborted.
Run(o) ==
  /\ phase[o] = "open"
  /\ ~aborted[o]
  /\ inflight[o] < MaxInFlight
  /\ inflight' = [inflight EXCEPT ![o] = @ + 1]
  /\ UNCHANGED <<phase, aborted, abandoned, resource>>

Settle(o) ==
  /\ inflight[o] > 0
  /\ inflight' = [inflight EXCEPT ![o] = @ - 1]
  /\ UNCHANGED <<phase, aborted, abandoned, resource>>

SettleAbandoned(o) ==
  /\ abandoned[o] > 0
  /\ abandoned' = [abandoned EXCEPT ![o] = @ - 1]
  /\ UNCHANGED <<phase, aborted, inflight, resource>>

\* [Symbol.asyncDispose], step 1: the abort reaches every open descendant synchronously.
Close(o) ==
  /\ phase[o] = "open"
  /\ phase' = [phase EXCEPT ![o] = "waiting"]
  /\ aborted' = [d \in Owners |-> IF d \in Subtree(o) /\ phase[d] # "unborn"
                                     THEN TRUE ELSE aborted[d]]
  /\ UNCHANGED <<inflight, abandoned, resource>>

\* Step 2 ends when in-flight work has settled, or grace expires and it is abandoned.
GraceExpires(o) ==
  /\ FiniteGrace
  /\ phase[o] = "waiting"
  /\ inflight[o] > 0
  /\ abandoned' = [abandoned EXCEPT ![o] = @ + inflight[o]]
  /\ inflight' = [inflight EXCEPT ![o] = 0]
  /\ UNCHANGED <<phase, aborted, resource>>

FinishWait(o) ==
  /\ phase[o] = "waiting"
  /\ WaitForWork => inflight[o] = 0
  /\ phase' = [phase EXCEPT ![o] = "closingChildren"]
  /\ UNCHANGED <<aborted, inflight, abandoned, resource>>

\* Step 3: the parent's stack disposes each open child, joining any close already under way.
CloseChildOf(o, c) ==
  /\ phase[o] = "closingChildren"
  /\ c \in Children(o)
  /\ Close(c)

FinishChildren(o) ==
  /\ phase[o] = "closingChildren"
  /\ \A c \in Children(o) : phase[c] \in {"unborn", "released"}
  /\ phase' = [phase EXCEPT ![o] = "releasing"]
  /\ UNCHANGED <<aborted, inflight, abandoned, resource>>

\* Step 4: resources, LIFO.
Release(o) ==
  /\ phase[o] = "releasing"
  /\ phase' = [phase EXCEPT ![o] = "released"]
  /\ resource' = [resource EXCEPT ![o] = IF @ = "held" THEN "released" ELSE @]
  /\ UNCHANGED <<aborted, inflight, abandoned>>

CloseStep(o) ==
  \/ GraceExpires(o) \/ FinishWait(o) \/ FinishChildren(o) \/ Release(o)
  \/ \E c \in Owners : CloseChildOf(o, c)

Next ==
  \E o \in Owners :
    \/ CreateChild(o) \/ Acquire(o) \/ Run(o) \/ Settle(o) \/ SettleAbandoned(o)
    \/ Close(o) \/ CloseStep(o)

Spec == Init /\ [][Next]_vars /\ \A o \in Owners : WF_vars(CloseStep(o))

-----------------------------------------------------------------------------
\* Safety

NoReleaseWithLiveWork ==
  \A o \in Owners : phase[o] \in {"closingChildren", "releasing", "released"} => inflight[o] = 0

ChildrenBeforeResources ==
  \A o \in Owners : resource[o] = "released" =>
    \A c \in Children(o) : phase[c] \in {"unborn", "released"}

NothingOutlivesItsOwner ==
  \A o \in Owners : phase[o] = "released" =>
    \A d \in Subtree(o) : phase[d] \in {"unborn", "released"} /\ inflight[d] = 0

ClosingImpliesAborted ==
  \A o \in Owners : phase[o] \in Closing \cup {"released"} => aborted[o]

NoWorkStartsAfterAbort ==
  [][\A o \in Owners : inflight'[o] > inflight[o] => ~aborted[o]]_vars

\* Liveness

CloseCompletes == \A o \in Owners : phase[o] = "waiting" ~> phase[o] = "released"

=============================================================================
