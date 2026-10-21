---------------------------- MODULE EngineRefines ----------------------------
(* The engine over the seam implements the contract's stream, per epoch. *)
EXTENDS EngineOverStore
AbsL == INSTANCE AbstractLog WITH alog <- [p \in 1..Len(log) |-> log[p].wid], aepoch <- epoch, Lossy <- TRUE
AbsS == INSTANCE AbstractLog WITH alog <- [p \in 1..Len(log) |-> log[p].wid], aepoch <- epoch, Lossy <- FALSE
AbsLossy == AbsL!Spec
AbsStrict == AbsS!Spec
=============================================================================
