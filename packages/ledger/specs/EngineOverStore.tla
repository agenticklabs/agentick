---------------------------- MODULE EngineOverStore ----------------------------
(* The engine (src/engine.ts `run`) over the store seam (src/store.ts), one stream.

   An engine runs a request through the machine in DESIGN.md: `load` the epoch, the head and
   the request's receipt in one consistent read; `decide` purely from that; `commit` with a
   compare-and-set on the epoch and the head it loaded. A `false` reply — which a duplicate
   of a commit that landed can return — an unknown outcome, or a failed load sends it back to
   `load`, where a receipt means the append landed, and a head that moved or an epoch that
   changed since a commit with an unknown outcome means that commit can never land. The
   deadline may pass before any round after the first (`Deadline`; `MaxAttempts` rounds force
   it): with a commit's outcome unknown it `settle`s — one more load; a receipt is `ok`, a
   moved head or changed epoch is `unavailable`, anything else is `ambiguous` — and otherwise
   nothing of its own was written. Several engines may run the same
   request, as when a caller retries on another host. Commits are lost, duplicated and
   delayed, replies are lost, loads fail, and the store may fail over lossily, dropping a
   suffix of its log and moving its epoch on.

   An entry records the entry it was chained after; its identity is its writeId and the epoch
   it was written in. Every engine action here is a row of `step` in src/machine.ts, or the
   admission before it (specs/README.md); EngineTrace.tla checks the code's recorded runs
   against them.

   Controls (see the .cfg files):
     Matches     <- MatchesNextOnly     compare only the length,
                                        no hash, no epoch               -> ChainIntact
     Matches     <- MatchesHeadOnly     ignore the epoch                -> NoFalseConflict
     AtomicLoad  <- SplitLoad           receipt read before the head    -> NoFalseConflict
     UseReceipt  <- IgnoreReceipt       replan without the receipt      -> OncePerWriteId
     LoadFailure <- LoadFailureGivesUp  a failed load as not written    -> TruthfulUnavailable
     PrefixFence <- IgnorePrefix        compare next, not the prefix    -> FenceRespectsBelief
     UnsentLands <- UnsentLies          "not sent" about a commit that
                                        landed                          -> TruthfulUnavailable

   Not modelled: `replay()`'s refusals (write-id-reused, corrupt), the limits and the
   terminal exemption (`MaxLen -> bounded` stands in), seals and archives, which Ledger.tla
   carries. *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Engines, MaxAttempts, MaxLen

\* "w1" creates the stream; "w2" appends unfenced; "w3" is fenced on the one-entry prefix its
\* caller read (expect.next = 1 with lastHash).
Requests == {[wid |-> "w1", fenced |-> TRUE, prefix |-> FALSE, next |-> 0],
             [wid |-> "w2", fenced |-> FALSE, prefix |-> FALSE, next |-> 0],
             [wid |-> "w3", fenced |-> TRUE, prefix |-> TRUE, next |-> 1]}
Genesis == <<"genesis", 0>>
NoReq == [wid |-> "none", fenced |-> FALSE, prefix |-> FALSE, next |-> 0]
Settled == [open |-> FALSE, head |-> <<>>, epoch |-> 0]

VARIABLES
  log,      \* the store: Seq of [wid, epoch, prev, by]: `by` is the engine whose commit wrote it
  epoch,    \* the store's epoch: moved on by a lossy failover
  phase,    \* engine -> "idle" | "load" | "head" | "decide" | "commit" | "settle" | "done" (machine.ts: Machine.phase)
  req,      \* engine -> its request
  belief,   \* engine -> the log its caller read before asking (what lastHash stands for)
  view,     \* engine -> the log as it loaded it
  receipt,  \* engine -> [at, epoch]: the positions its writeId held at load, and that read's epoch
  unres,    \* engine -> [open, head, epoch]: a commit with an unknown outcome and what it was conditional on
  attempt,  \* engine -> rounds completed (machine.ts: Round.attempt)
  result,   \* engine -> [kind, at, epoch]
  sent,     \* engines that have sent at least one commit
  net,      \* commits in flight: [e, attempt, ifHead, epoch]
  replies,  \* replies in flight: [e, attempt, ok, epoch]
  hist      \* every prefix, up to the longest fence, of a log the store has held: what a caller may have read
vars == <<log, epoch, phase, req, belief, view, receipt, unres, attempt, result, sent, net, replies, hist>>

Ident(entry) == <<entry.wid, entry.epoch>>
Tip(seq) == IF seq = <<>> THEN Genesis ELSE Ident(seq[Len(seq)])
Positions(seq, wid) == {p \in 0..(Len(seq) - 1) : seq[p + 1].wid = wid}
None == [kind |-> "none", at |-> 0, epoch |-> 0]
Result(kind, at, g) == [kind |-> kind, at |-> at, epoch |-> g]

-----------------------------------------------------------------------------
\* What the controls replace.

\* The compare-and-set: the epoch, and the head as the whole prefix, standing for
\* (next, lastHash).
Matches(m) == log = m.ifHead /\ m.epoch = epoch

\* Defect: compare `next` only — a store with neither the hash nor a trustworthy epoch. Within
\* one epoch the length fixes the prefix, so `lastHash` is what protects a store whose epoch
\* cannot be relied on (a restore from backup it did not count).
MatchesNextOnly(m) == Len(log) = Len(m.ifHead)

\* Defect: compare the head, not the epoch.
MatchesHeadOnly(m) == log = m.ifHead

\* `load` reads the head and the receipt in one step.
AtomicLoad == TRUE

\* Defect: the receipt is read first, the head in a later step.
SplitLoad == FALSE

\* A receipt in the loaded state is the answer.
UseReceipt == TRUE

\* Defect: decide as if there were no receipt.
IgnoreReceipt == FALSE

\* A prefix fence compares the caller's belief about the whole prefix.
PrefixFence == TRUE

\* Defect: compare the length only.
IgnorePrefix == FALSE

\* A store that refuses a commit as "certainly not sent" (LedgerUnavailable) wrote nothing.
UnsentLands == FALSE

\* Defect: the store says "not sent" about a commit that landed.
UnsentLies == TRUE

-----------------------------------------------------------------------------

Finish(e, res) ==
  /\ phase' = [phase EXCEPT ![e] = "done"]
  /\ result' = [result EXCEPT ![e] = res]

\* Another round (machine.ts: `again`): back to `load`, where the next load or the deadline
\* decides.
Again(e) ==
  /\ phase' = [phase EXCEPT ![e] = "load"]
  /\ attempt' = [attempt EXCEPT ![e] = @ + 1]
  /\ UNCHANGED result

\* A failed load is one more round.
LoadFailure(e) == Again(e)

\* Defect: report a failed load as not written.
LoadFailureGivesUp(e) == Finish(e, Result("unavailable", 0, epoch)) /\ UNCHANGED attempt

-----------------------------------------------------------------------------

Init ==
  /\ log = <<>>
  /\ epoch = 0
  /\ phase = [e \in Engines |-> "idle"]
  /\ req = [e \in Engines |-> NoReq]
  /\ belief = [e \in Engines |-> <<>>]
  /\ view = [e \in Engines |-> <<>>]
  /\ receipt = [e \in Engines |-> [at |-> {}, epoch |-> 0]]
  /\ unres = [e \in Engines |-> Settled]
  /\ attempt = [e \in Engines |-> 0]
  /\ result = [e \in Engines |-> None]
  /\ sent = {}
  /\ net = {}
  /\ replies = {}
  /\ hist = {<<>>}

\* What a caller believes in that no store ever held: a fence over a prefix nobody wrote.
Phantom(n) == [k \in 1..n |-> [wid |-> "none", epoch |-> 0, prev |-> Genesis, by |-> "none"]]

\* A prefix-fenced request is asked by a caller who read `next` entries of some log the store
\* has held — others may have appended since, or a failover may have replaced them — or who
\* believes in a prefix the store never held.
Start(e, r) ==
  /\ phase[e] = "idle"
  /\ phase' = [phase EXCEPT ![e] = "load"]
  /\ req' = [req EXCEPT ![e] = r]
  /\ IF r.prefix
     THEN \/ \E h \in hist : Len(h) = r.next /\ belief' = [belief EXCEPT ![e] = h]
          \/ belief' = [belief EXCEPT ![e] = Phantom(r.next)]
     ELSE belief' = [belief EXCEPT ![e] = <<>>]
  /\ UNCHANGED <<log, epoch, view, receipt, unres, attempt, result, sent, net, replies>>

\* The head; a commit whose outcome is unknown can no longer land once the head has moved or
\* the epoch has changed.
ReadHead(e) ==
  /\ view' = [view EXCEPT ![e] = log]
  /\ unres' = [unres EXCEPT ![e] = IF @.open /\ (@.head # log \/ @.epoch # epoch) THEN Settled ELSE @]

\* The receipt; with AtomicLoad, the head in the same step.
Load(e) ==
  /\ phase[e] = "load" /\ attempt[e] < MaxAttempts
  /\ receipt' = [receipt EXCEPT ![e] = [at |-> Positions(log, req[e].wid), epoch |-> epoch]]
  /\ IF AtomicLoad
     THEN /\ ReadHead(e)
          /\ phase' = [phase EXCEPT ![e] = "decide"]
     ELSE /\ phase' = [phase EXCEPT ![e] = "head"]
          /\ UNCHANGED <<view, unres>>
  /\ UNCHANGED <<log, epoch, req, belief, attempt, result, sent, net, replies>>

LoadHead(e) ==
  /\ phase[e] = "head"
  /\ ReadHead(e)
  /\ phase' = [phase EXCEPT ![e] = "decide"]
  /\ UNCHANGED <<log, epoch, req, belief, receipt, attempt, result, sent, net, replies>>

FailLoad(e) ==
  /\ phase[e] \in {"load", "head"} /\ attempt[e] < MaxAttempts
  /\ LoadFailure(e)
  /\ UNCHANGED <<log, epoch, req, belief, view, receipt, unres, sent, net, replies>>

\* The contract's order: replay, then the fence, then the write.
Decide(e) ==
  /\ phase[e] = "decide"
  /\ LET r == req[e] IN
     CASE UseReceipt /\ receipt[e].at # {} ->
            /\ Finish(e, Result("ok", CHOOSE p \in receipt[e].at : TRUE, receipt[e].epoch))
            /\ UNCHANGED <<sent, net, attempt>>
       [] r.fenced /\ (r.next # Len(view[e]) \/ (r.prefix /\ PrefixFence /\ view[e] # belief[e])) ->
            /\ Finish(e, Result("conflict", 0, epoch))
            /\ UNCHANGED <<sent, net, attempt>>
       [] Len(view[e]) = MaxLen ->
            /\ Finish(e, Result("bounded", 0, epoch))
            /\ UNCHANGED <<sent, net, attempt>>
       [] OTHER ->
            /\ net' = net \cup {[e |-> e, attempt |-> attempt[e], ifHead |-> view[e], epoch |-> receipt[e].epoch]}
            /\ sent' = sent \cup {e}
            /\ phase' = [phase EXCEPT ![e] = "commit"]
            /\ UNCHANGED <<result, attempt>>
  /\ UNCHANGED <<log, epoch, req, belief, view, receipt, unres, replies>>

\* One server-side compare-and-set. The message may stay in flight: it can be duplicated.
StoreCommit(m) ==
  /\ m \in net
  /\ \E keep \in BOOLEAN : net' = IF keep THEN net ELSE net \ {m}
  /\ LET ok == Matches(m) IN
     /\ log' = IF ok THEN Append(log, [wid |-> req[m.e].wid, epoch |-> epoch, prev |-> Tip(m.ifHead), by |-> m.e])
                     ELSE log
     /\ replies' = replies \cup {[e |-> m.e, attempt |-> m.attempt, ok |-> ok, epoch |-> epoch]}
  /\ UNCHANGED <<epoch, phase, req, belief, view, receipt, unres, attempt, result, sent>>

\* A reply for the round the engine is in; any other is stale and ignored.
Reply(r) ==
  /\ r \in replies
  /\ replies' = replies \ {r}
  /\ IF phase[r.e] = "commit" /\ attempt[r.e] = r.attempt
     THEN IF r.ok
          THEN /\ Finish(r.e, Result("ok", Len(view[r.e]), r.epoch))
               /\ UNCHANGED <<attempt, unres>>
          \* `false` proves only that this evaluation found another head or epoch: a duplicate
          \* of the same commit may have landed. Settle it like an unknown outcome.
          ELSE /\ unres' = [unres EXCEPT ![r.e] = [open |-> TRUE, head |-> view[r.e], epoch |-> receipt[r.e].epoch]]
               /\ Again(r.e)
     ELSE UNCHANGED <<phase, result, attempt, unres>>
  /\ UNCHANGED <<log, epoch, req, belief, view, receipt, sent, net>>

\* The store refuses the commit as certainly not sent — which it may only say when no copy of
\* it, a driver's retransmit included, has reached the store. Nothing changes about what may
\* land. (engine.ts: a thrown LedgerUnavailable leaves `unresolved` as it was.)
Refuse(m) ==
  /\ m \in net
  /\ phase[m.e] = "commit" /\ attempt[m.e] = m.attempt
  /\ UnsentLands \/ ~\E p \in 1..Len(log) : log[p].by = m.e
  /\ net' = net \ {m}
  /\ log' = IF UnsentLands /\ Matches(m)
            THEN Append(log, [wid |-> req[m.e].wid, epoch |-> epoch, prev |-> Tip(m.ifHead), by |-> m.e])
            ELSE log
  /\ Again(m.e)
  /\ UNCHANGED <<epoch, req, belief, view, receipt, unres, sent, replies>>

\* No answer: the commit may have landed. Remember what it was conditional on; the next load decides.
Timeout(e) ==
  /\ phase[e] = "commit"
  /\ unres' = [unres EXCEPT ![e] = [open |-> TRUE, head |-> view[e], epoch |-> receipt[e].epoch]]
  /\ Again(e)
  /\ UNCHANGED <<log, epoch, req, belief, view, receipt, sent, net, replies>>

\* The deadline passes, or the ledger closes, before another round (machine.ts: the
\* `deadline` input): with a commit's outcome unknown, settle; otherwise nothing of this
\* call was written. `MaxAttempts` rounds force it, standing for the clock.
Deadline(e) ==
  /\ phase[e] = "load" /\ attempt[e] > 0
  /\ IF unres[e].open
     THEN phase' = [phase EXCEPT ![e] = "settle"] /\ UNCHANGED result
     ELSE Finish(e, Result("unavailable", 0, epoch))
  /\ UNCHANGED <<log, epoch, req, belief, view, receipt, unres, attempt, sent, net, replies>>

\* The last load after the deadline: a receipt answers; a moved head or a changed epoch
\* means no commit of this call can land; otherwise nothing is known.
Settle(e) ==
  /\ phase[e] = "settle"
  /\ LET at == Positions(log, req[e].wid) IN
     IF at # {} THEN Finish(e, Result("ok", CHOOSE p \in at : TRUE, epoch))
     ELSE IF log # unres[e].head \/ epoch # unres[e].epoch THEN Finish(e, Result("unavailable", 0, epoch))
     ELSE Finish(e, Result("ambiguous", 0, epoch))
  /\ UNCHANGED <<log, epoch, req, belief, view, receipt, unres, attempt, sent, net, replies>>

FailSettle(e) ==
  /\ phase[e] = "settle"
  /\ Finish(e, Result("ambiguous", 0, epoch))
  /\ UNCHANGED <<log, epoch, req, belief, view, receipt, unres, attempt, sent, net, replies>>

\* A failover keeps a prefix — all of it, when the replica was caught up — and moves the epoch
\* on, an empty log's included: a partition fails over for every stream in it.
LossyFailover ==
  /\ \E keep \in 0..Len(log) : log' = SubSeq(log, 1, keep)
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<phase, req, belief, view, receipt, unres, attempt, result, sent, net, replies>>

DropCommit(m) ==
  /\ m \in net
  /\ net' = net \ {m}
  /\ UNCHANGED <<log, epoch, phase, req, belief, view, receipt, unres, attempt, result, sent, replies>>

DropReply(r) ==
  /\ r \in replies
  /\ replies' = replies \ {r}
  /\ UNCHANGED <<log, epoch, phase, req, belief, view, receipt, unres, attempt, result, sent, net>>

EngineStep(e) ==
  \/ Load(e) \/ LoadHead(e) \/ FailLoad(e) \/ Decide(e) \/ Timeout(e)
  \/ Deadline(e) \/ Settle(e) \/ FailSettle(e)

\* The longest prefix a request fences on ("w3"); longer prefixes of a held log cannot be read.
MaxBelief == 1

\* The store remembers every prefix, up to that length, of every log it has held, for `Start`.
Prefixes(l) == {SubSeq(l, 1, n) : n \in 0..(IF Len(l) < MaxBelief THEN Len(l) ELSE MaxBelief)}
Remembered == hist' = hist \cup Prefixes(log')

Next ==
  /\ \/ \E e \in Engines : (\E r \in Requests : Start(e, r)) \/ EngineStep(e)
     \/ \E m \in net : StoreCommit(m) \/ DropCommit(m) \/ Refuse(m)
     \/ \E r \in replies : Reply(r) \/ DropReply(r)
     \/ LossyFailover
  /\ Remembered

Spec == Init /\ [][Next]_vars

Bounded == Len(log) <= MaxLen /\ epoch <= 1 /\ Cardinality(net) <= 2 /\ Cardinality(replies) <= 2
BoundedWide == Len(log) <= MaxLen /\ epoch <= 1 /\ Cardinality(net) <= 3 /\ Cardinality(replies) <= 3

EngineSymmetry == Permutations(Engines)

-----------------------------------------------------------------------------
\* Liveness.

\* Every fault, at most one failover; the engine's own steps are weakly fair.
FaultyNext ==
  /\ \/ \E e \in Engines : (\E r \in Requests : Start(e, r)) \/ EngineStep(e)
     \/ \E m \in net : StoreCommit(m) \/ DropCommit(m) \/ Refuse(m)
     \/ \E r \in replies : Reply(r) \/ DropReply(r)
     \/ epoch = 0 /\ LossyFailover
  /\ Remembered
FairFaulty ==
  Init /\ [][FaultyNext]_vars /\ \A e \in Engines : WF_vars(EngineStep(e) /\ Remembered)

\* No faults: nothing dropped or delayed, no failed loads, no failover, and the deadline does
\* not pass; the store answers the current attempt's commit. One engine never needs a second
\* round, so `Load`'s bound is never reached.
CleanNext ==
  /\ \/ \E e \in Engines : (\E r \in Requests : Start(e, r)) \/ Load(e) \/ Decide(e) \/ Settle(e)
     \/ \E m \in net : StoreCommit(m)
     \/ \E r \in replies : Reply(r)
  /\ Remembered
FairClean ==
  /\ Init /\ [][CleanNext]_vars
  /\ \A e \in Engines : WF_vars((Load(e) \/ Decide(e) \/ Settle(e)) /\ Remembered)
  /\ \A e \in Engines :
       WF_vars(\E m \in net : m.e = e /\ m.attempt = attempt[e] /\ StoreCommit(m) /\ Remembered)
  /\ \A e \in Engines :
       WF_vars(\E r \in replies : r.e = e /\ r.attempt = attempt[e] /\ Reply(r) /\ Remembered)

\* Every call returns.
Terminates == \A e \in Engines : phase[e] = "load" ~> phase[e] = "done"

\* Without faults, every call returns a definite result.
Definite ==
  \A e \in Engines : phase[e] = "load" ~> (phase[e] = "done" /\ result[e].kind \in {"ok", "conflict", "bounded"})

-----------------------------------------------------------------------------

\* Every entry is chained after the entry that precedes it in the log.
ChainIntact ==
  \A p \in 1..Len(log) : log[p].prev = (IF p = 1 THEN Genesis ELSE Ident(log[p - 1]))

\* A writeId is in the log at most once, across retries, duplicates and failovers.
OncePerWriteId == \A r \in Requests : Cardinality(Positions(log, r.wid)) <= 1

\* An ok means the position holds the engine's own append, while its epoch stands.
FenceIdentity ==
  \A e \in Engines :
    result[e].kind = "ok" /\ result[e].epoch = epoch /\ result[e].at < Len(log)
      => log[result[e].at + 1].wid = req[e].wid

\* An ok for a prefix-fenced request was chained after the tip its caller believed in.
FenceRespectsBelief ==
  \A e \in Engines :
    req[e].prefix /\ result[e].kind = "ok" /\ result[e].epoch = epoch /\ result[e].at < Len(log)
      => log[result[e].at + 1].prev = Tip(belief[e])

\* The same, by content alone: an entry's identity here carries its epoch, which a hash does
\* not, so this is the defect a code fence could actually have (the control's target).
FenceRespectsBeliefWid ==
  \A e \in Engines :
    req[e].prefix /\ result[e].kind = "ok" /\ result[e].epoch = epoch /\ result[e].at < Len(log)
      => log[result[e].at + 1].prev[1] = Tip(belief[e])[1]

\* A conflict means no commit of this call ever lands: not now, not after a failover.
NoFalseConflict ==
  \A e \in Engines : result[e].kind = "conflict" => \A p \in 1..Len(log) : log[p].by # e

\* `unavailable` means this call wrote nothing, and never will.
TruthfulUnavailable ==
  \A e \in Engines : result[e].kind = "unavailable" => \A p \in 1..Len(log) : log[p].by # e

-----------------------------------------------------------------------------
\* Reachability: each must be violated.

NeverReplayedFromReceipt ==
  \A e \in Engines : ~(phase[e] = "done" /\ result[e].kind = "ok" /\ receipt[e].at # {})
NeverStaleBelief ==
  \A e \in Engines :
    req[e].prefix /\ phase[e] # "idle" =>
      Len(log) >= Len(belief[e]) /\ SubSeq(log, 1, Len(belief[e])) = belief[e]
NeverFailedOver == epoch = 0
NeverConflicts == \A e \in Engines : result[e].kind # "conflict"
NeverAmbiguous == \A e \in Engines : result[e].kind # "ambiguous"
NeverUnavailable == \A e \in Engines : result[e].kind # "unavailable"
NeverUnavailableAfterCommit == \A e \in Engines : result[e].kind = "unavailable" => e \notin sent
NeverPrefixOk == \A e \in Engines : ~(req[e].prefix /\ result[e].kind = "ok")

=============================================================================
