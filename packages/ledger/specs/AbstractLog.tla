---------------------------- MODULE AbstractLog ----------------------------
(* The contract's stream for EngineOverStore's requests: a sequence of writeIds, each at most
   once; "w1" only as the first entry, "w3" only as the second. Truncate is a failover: a
   prefix survives, all of it when nothing was lost, and the epoch moves on. EngineOverStore
   refines the lossy form and, as it must, not the strict one. *)
EXTENDS Naturals, Sequences
CONSTANT Lossy
VARIABLES alog, aepoch
Wids(s) == {s[p] : p \in 1..Len(s)}
Init == alog = <<>> /\ aepoch = 0
AppendW(w) ==
  /\ w \notin Wids(alog)
  /\ w = "w1" => alog = <<>>
  /\ w = "w3" => Len(alog) = 1
  /\ alog' = Append(alog, w) /\ UNCHANGED aepoch
Truncate ==
  /\ Lossy
  /\ \E k \in 0..Len(alog) : alog' = SubSeq(alog, 1, k)
  /\ aepoch' = aepoch + 1
Next == AppendW("w1") \/ AppendW("w2") \/ AppendW("w3") \/ Truncate
Spec == Init /\ [][Next]_<<alog, aepoch>>
=============================================================================
