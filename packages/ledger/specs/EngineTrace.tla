------------------------------ MODULE EngineTrace ------------------------------
(* Trace validation: a recorded run of the engine (EngineTraces.tla, written by
   src/__tests__/engine/traces.spec.ts) is a behaviour of EngineOverStore.tla.

   The trace is the events `env.observe` saw, in order. Each observed event is matched to the
   engine action it names, pinned to what the event carries — the epoch and head a load saw,
   the round, the outcome — and advances the index; what the engine cannot see — the store
   evaluating a commit, dropping a message, failing over, the clock running out while a
   commit's outcome is unknown — is free to happen between events. The trace is accepted when
   some interleaving consumes it all and leaves every engine done, so `TraceNotAccepted` must
   be violated: check.sh runs each trace that way, and a run the model has no behaviour for is
   a transition the code took and the model forbids, or a rule the model holds too strictly.

   Known over-strictness, kept out of the recordings: the model's entry identity includes the
   epoch, so a prefix fence over an entry re-landed byte-identically after a failover is a
   conflict here and an `ok` in the code, whose hashes carry no epoch
   (`FenceRespectsBeliefWid` is the content-level statement). *)
EXTENDS EngineOverStore, EngineTraces, EngineTracesRejected

\* Which suite, and which trace in it: the recordings (`Accepted`), or the hand-written runs
\* the check must refuse (`Rejected`, EngineTracesRejected.tla).
CONSTANTS TraceIndex, Suite(_)

VARIABLE i

Accepted(n) == Traces[n]
Rejected(n) == RejectedTraces[n]
Trace == Suite(TraceIndex)
ReqOf(wid) == CHOOSE r \in Requests : r.wid = wid

\* The observed event at `i`, as the action it names.
Observed(ev) ==
  CASE ev.kind = "admitted" -> Start(ev.e, ReqOf(ev.wid))
    [] ev.kind = "loaded" ->
         Load(ev.e) /\ epoch = ev.epoch /\ Len(log) = ev.next /\ attempt[ev.e] + 1 = ev.attempt
    [] ev.kind = "loadFailed" -> FailLoad(ev.e)
    [] ev.kind = "decided" ->
         /\ Decide(ev.e)
         /\ IF ev.decision = "write" THEN phase'[ev.e] = "commit" ELSE result'[ev.e].kind = ev.decision
    [] ev.kind = "commitReplied" ->
         /\ phase[ev.e] = "commit"
         /\ \E r \in replies : r.e = ev.e /\ r.attempt = attempt[ev.e] /\ r.ok = ev.applied /\ Reply(r)
    [] ev.kind = "commitFailed" ->
         IF ev.outcome = "unsent" THEN \E m \in net : m.e = ev.e /\ Refuse(m) ELSE Timeout(ev.e)
    \* With a world seen, the settle load; without one, a failed settle load or the deadline
    \* with nothing unresolved.
    [] ev.kind = "settled" ->
         /\ attempt[ev.e] = ev.attempts
         /\ IF "epoch" \in DOMAIN ev
            THEN Settle(ev.e) /\ epoch = ev.epoch /\ Len(log) = ev.next /\ result'[ev.e].kind = ev.outcome
            ELSE \/ FailSettle(ev.e) /\ ev.outcome = "ambiguous"
                 \/ Deadline(ev.e) /\ ~unres[ev.e].open /\ ev.outcome = "unavailable"
    \* `commitSent` is said with `decided=write`, which `Decide` already is; `backoff` is the
    \* interpreter's wait, outside the model.
    [] ev.kind \in {"commitSent", "backoff"} -> UNCHANGED vars

\* What happens between events, unseen by the engine.
Free ==
  \/ \E m \in net : StoreCommit(m) \/ DropCommit(m)
  \/ \E r \in replies : DropReply(r)
  \/ LossyFailover
  \/ \E e \in Engines : unres[e].open /\ Deadline(e)

TraceInit == Init /\ i = 1
TraceNext ==
  /\ \/ i <= Len(Trace) /\ Observed(Trace[i]) /\ i' = i + 1
     \/ Free /\ UNCHANGED i
  /\ Remembered
TraceSpec == TraceInit /\ [][TraceNext]_<<vars, i>>

\* Free steps roam between events; a rejected trace must still end.
TraceBounded == epoch <= 2 /\ Cardinality(net) <= 3 /\ Cardinality(replies) <= 3

\* Must be violated: the whole trace was consumed and every engine it started is done.
TraceNotAccepted == i <= Len(Trace) \/ \E e \in Engines : phase[e] \notin {"idle", "done"}

=============================================================================
