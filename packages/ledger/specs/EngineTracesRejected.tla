------------------------- MODULE EngineTracesRejected -------------------------
(* Runs the trace check must refuse, written by hand in the recorder's shape: each is a lie a
   defective engine could tell with well-formed events, and each was accepted by an earlier
   EngineTrace.tla (review 6, mutation pass). check.sh runs them with `Suite <- Rejected` and
   fails if TLC reaches the end of one: a control for the trace check itself. *)

RejectedTraces == <<
  \* rejected 1: settled-unavailable-in-an-unchanged-world
  \* A settle load that saw the world the commit was conditional on can only say ambiguous.
  <<
    [kind |-> "admitted", e |-> "e1", wid |-> "w1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 1, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitFailed", e |-> "e1", outcome |-> "unknown"],
    [kind |-> "backoff", e |-> "e1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 2, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitFailed", e |-> "e1", outcome |-> "unknown"],
    [kind |-> "settled", e |-> "e1", outcome |-> "unavailable", attempts |-> 2, epoch |-> 0, next |-> 0]
  >>,
  \* rejected 2: settled-ambiguous-after-the-head-moved
  \* Another host landed; a moved head with no receipt is unavailable, not ambiguous.
  <<
    [kind |-> "admitted", e |-> "e1", wid |-> "w1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 1, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitFailed", e |-> "e1", outcome |-> "unknown"],
    [kind |-> "admitted", e |-> "e2", wid |-> "w2"],
    [kind |-> "loaded", e |-> "e2", attempt |-> 1, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e2", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e2"],
    [kind |-> "commitReplied", e |-> "e2", applied |-> TRUE],
    [kind |-> "settled", e |-> "e1", outcome |-> "ambiguous", attempts |-> 1, epoch |-> 0, next |-> 1]
  >>,
  \* rejected 3: a-double-write
  \* The second load saw the first commit's entry, so the receipt was there; deciding to write
  \* again appends the writeId twice.
  <<
    [kind |-> "admitted", e |-> "e1", wid |-> "w2"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 1, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitFailed", e |-> "e1", outcome |-> "unknown"],
    [kind |-> "backoff", e |-> "e1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 2, epoch |-> 0, next |-> 1],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitReplied", e |-> "e1", applied |-> TRUE]
  >>,
  \* rejected 4: a-run-left-mid-flight
  \* Every append the scenarios make is awaited: a trace that stops before the engine is done is
  \* not a run.
  <<
    [kind |-> "admitted", e |-> "e1", wid |-> "w1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 1, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"]
  >>,
  \* rejected 5: a-sixth-round
  \* The recorded clock allows five; `MaxAttempts` in EngineTrace.cfg says so.
  <<
    [kind |-> "admitted", e |-> "e1", wid |-> "w1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 1, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitFailed", e |-> "e1", outcome |-> "unsent"],
    [kind |-> "backoff", e |-> "e1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 2, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitFailed", e |-> "e1", outcome |-> "unsent"],
    [kind |-> "backoff", e |-> "e1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 3, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitFailed", e |-> "e1", outcome |-> "unsent"],
    [kind |-> "backoff", e |-> "e1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 4, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitFailed", e |-> "e1", outcome |-> "unsent"],
    [kind |-> "backoff", e |-> "e1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 5, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitFailed", e |-> "e1", outcome |-> "unsent"],
    [kind |-> "backoff", e |-> "e1"],
    [kind |-> "loaded", e |-> "e1", attempt |-> 6, epoch |-> 0, next |-> 0],
    [kind |-> "decided", e |-> "e1", decision |-> "write"],
    [kind |-> "commitSent", e |-> "e1"],
    [kind |-> "commitFailed", e |-> "e1", outcome |-> "unsent"],
    [kind |-> "settled", e |-> "e1", outcome |-> "unavailable", attempts |-> 6]
  >>
>>

=============================================================================
