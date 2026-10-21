---------------------------- MODULE Ledger ----------------------------
(* The ledger contract (src/contract.ts) as a state machine, independent of any store.

   Writers append batches to streams over a network that drops, delays and duplicates
   requests and drops replies; a writer may give up, and retries with the same writeId.
   Entries differ only by writeId, as when two hosts replay one deterministic run.

   A stream is its sequence of entries. Sealed and the receipts are derived from it; the
   low-water mark and the reclaimed prefix are the other per-stream facts. What a writer
   knows of a stream is a prefix of it, standing for `lastHash`. A redaction appends an audit
   entry naming the position it nulled: the one entry a seal admits, and once per position.

   Reclaiming an archived prefix drops its entries' writeIds — receipts live exactly as
   long as their entries — but never their positions. It waits out the retention window,
   modelled as: no copy of a reclaimed writeId's request is still pending or in flight.

   Controls replace one definition with a defect (see the .cfg files):
     Replays        <- ReplaysByContent     -> FenceIdentity
     Replays        <- ReplaysFencedOnly    -> AtMostOncePerWriteId
     Replays        <- ReplaysUnfencedOnly  -> NoFalseRefusal
     Replays        <- ReplaysUnlessSealed  -> NoFalseRefusal
     Sealed         <- SealedLastOnly       -> SealedIsFinal
     Archive        <- ArchiveByDelete      -> PositionImmutable
     Archive        <- ArchiveRewrites      -> LogMatchesHist
     ArchiveFenced  <- ArchiveUnfenced      -> ArchiveIsCovered
     ReclaimAllowed <- ReclaimAnytime       -> AtMostOncePerWriteId *)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Writers, Streams, IdsPerWriter, MaxCopies, BatchSizes, MaxLen, MaxRedactions

Expects == {"any", "next", "prefix"}
\* Without failover a writer's known prefix is a true prefix, so "prefix" decides as "next"
\* does; the larger configs leave it out.
ExpectsNoPrefix == {"any", "next"}
None == [id |-> <<"none", 0>>]
Gone == <<"gone", 0>>

VARIABLES
  log,     \* stream -> Seq of [wid, uid, i, k, kind, base, ref]: entry i of a k-entry batch,
           \* written by a writer that knew `base` positions; `uid` is the writeId as a ghost
           \* that reclaim does not erase, standing for the entry's hash; `ref` is the position
           \* a redaction nulled, 0 otherwise
  low,     \* stream -> positions below this are archived
  cut,     \* stream -> positions below this are reclaimed: their writeIds are gone
  known,   \* writer -> stream -> the prefix the writer last learned
  pending, \* writer -> the request it is waiting on, or None
  used,    \* writer -> writeIds spent
  net,     \* in-flight requests: [req, copy]
  sent,    \* every <<writeId, copy>> ever sent
  replies, \* in-flight replies: [id, res]
  hist,    \* every <<stream, position, entry>> ever committed
  wins     \* every <<writer, stream, position, writeId>> an ok reported
vars == <<log, low, cut, known, pending, used, net, sent, replies, hist, wins>>

Min(set) == CHOOSE x \in set : \A y \in set : x <= y
Size(s) == Len(log[s])
RedactionsOf(s) == {<<s, q>> : q \in {r \in 1..Size(s) : log[s][r].kind = "redact"}}
Redactions == Cardinality(UNION {RedactionsOf(s) : s \in Streams})
IsRedacted(s, p) == \E q \in 1..Size(s) : log[s][q].kind = "redact" /\ log[s][q].ref = p
Positions(s, id) == {p \in 0..(Size(s) - 1) : log[s][p + 1].wid = id}
InFlight == {m.req.id : m \in net} \cup {pending[w].id : w \in Writers}
\* What `lastHash` compares: the entries' identities, whether or not their receipts are gone.
Ghosted(seq) == [p \in 1..Len(seq) |-> [seq[p] EXCEPT !.wid = Gone]]

Ok(entries, first, last, replayed) ==
  [kind |-> "ok", first |-> first, last |-> last, replayed |-> replayed,
   prefix |-> SubSeq(entries, 1, last + 1)]
Conflict(s) == [kind |-> "conflict", prefix |-> log[s]]
SealedRes == [kind |-> "sealed"]
ArchivedRes(s) == [kind |-> "archived", low |-> low[s]]

-----------------------------------------------------------------------------
\* What the controls replace.

\* A stream is sealed once a seal landed anywhere in it: the head's flag, in the code.
SealedBy(s) == \E p \in 1..Size(s) : log[s][p].kind = "seal"
Sealed(s) == SealedBy(s)

\* Defect: sealed means the last entry is the seal, which a redaction's audit entry undoes.
SealedLastOnly(s) == Size(s) > 0 /\ log[s][Size(s)].kind = "seal"

\* Where an earlier copy of this request landed, by its receipt: the first position its
\* writeId holds, while its entries are retained.
ByWriteId(q) == IF Positions(q.s, q.id) = {} THEN {} ELSE {Min(Positions(q.s, q.id))}
Replays(q) == ByWriteId(q)

\* Defect: a fenced retry recognised by the bytes at the expected position, which every
\* batch of the same shape shares.
ReplaysByContent(q) ==
  IF q.expect.kind = "any" THEN ByWriteId(q)
  ELSE IF /\ q.expect.next + Len(q.batch) <= Size(q.s)
          /\ \A i \in 1..Len(q.batch) :
               LET e == log[q.s][q.expect.next + i] IN
               e.i = i /\ e.k = Len(q.batch) /\ e.kind = q.batch[i]
       THEN {q.expect.next} ELSE {}

\* Defect: unfenced appends keep no receipts.
ReplaysFencedOnly(q) == IF q.expect.kind = "any" THEN {} ELSE ByWriteId(q)

\* Defect: fenced retries are not looked up by writeId, so they report conflict.
ReplaysUnfencedOnly(q) == IF q.expect.kind = "any" THEN ByWriteId(q) ELSE {}

\* Defect: a seal hides a replay: a retried seal reports sealed.
ReplaysUnlessSealed(q) == IF Sealed(q.s) THEN {} ELSE ByWriteId(q)

\* Archive below `at`: the entries stay until reclaimed, and no position is reused.
Archive(s, at) == [log |-> log[s], low |-> at]

\* Defect: delete the archived rows; the head is whatever rows remain.
ArchiveByDelete(s, at) == [log |-> <<>>, low |-> 0]

\* Defect: archiving rewrites the retained entries (a compaction bug).
ArchiveRewrites(s, at) ==
  [log |-> [p \in 1..Size(s) |-> IF p <= at THEN [log[s][p] EXCEPT !.kind = "data"] ELSE log[s][p]],
   low |-> at]

\* Only a fenced append may archive: its snapshot covers exactly what it archives.
ArchiveFenced(expect) == expect # "any"

\* Defect: archive at whatever the end is now.
ArchiveUnfenced(expect) == TRUE

\* Reclaim once the retention window has passed for every writeId reclaimed.
ReclaimAllowed(s, to) == \A p \in cut[s]..(to - 1) : log[s][p + 1].wid \notin InFlight

\* Defect: reclaim as soon as the prefix is archived.
ReclaimAnytime(s, to) == TRUE

-----------------------------------------------------------------------------

Init ==
  /\ log = [s \in Streams |-> <<>>]
  /\ low = [s \in Streams |-> 0]
  /\ cut = [s \in Streams |-> 0]
  /\ known = [w \in Writers |-> [s \in Streams |-> <<>>]]
  /\ pending = [w \in Writers |-> None]
  /\ used = [w \in Writers |-> 0]
  /\ net = {}
  /\ sent = {}
  /\ replies = {}
  /\ hist = {}
  /\ wins = {}

Read(w, s) ==
  /\ pending[w] = None
  /\ known' = [known EXCEPT ![w][s] = log[s]]
  /\ UNCHANGED <<log, low, cut, pending, used, net, sent, replies, hist, wins>>

(* append(s, { expect, entries, writeId, seal, archivePrior }), as the kinds of its entries:
   archivePrior makes the first a snapshot, seal adds a seal entry, and it is never empty. *)
Invoke(w, s, expect, n, seal, archive) ==
  /\ pending[w] = None
  /\ used[w] < IdsPerWriter
  /\ n > 0 \/ seal
  /\ archive => n > 0 /\ ArchiveFenced(expect)
  /\ LET batch == [i \in 1..n |-> IF i = 1 /\ archive THEN "snapshot" ELSE "data"]
                  \o (IF seal THEN <<"seal">> ELSE <<>>)
         q == [id |-> <<w, used[w] + 1>>, s |-> s, batch |-> batch,
               expect |-> [kind |-> expect, next |-> Len(known[w][s]), prefix |-> known[w][s]]]
     IN /\ pending' = [pending EXCEPT ![w] = q]
        /\ net' = net \cup {[req |-> q, copy |-> 1]}
        /\ sent' = sent \cup {<<q.id, 1>>}
  /\ used' = [used EXCEPT ![w] = @ + 1]
  /\ UNCHANGED <<log, low, cut, known, replies, hist, wins>>

\* The same request again, verbatim.
Retry(w, c) ==
  /\ pending[w] # None
  /\ <<pending[w].id, c>> \notin sent
  /\ net' = net \cup {[req |-> pending[w], copy |-> c]}
  /\ sent' = sent \cup {<<pending[w].id, c>>}
  /\ UNCHANGED <<log, low, cut, known, pending, used, replies, hist, wins>>

\* The writer stops waiting and learns nothing; its request may still land.
Abandon(w) ==
  /\ pending[w] # None
  /\ pending' = [pending EXCEPT ![w] = None]
  /\ UNCHANGED <<log, low, cut, known, used, net, sent, replies, hist, wins>>

Deliver(r) ==
  /\ r \in replies
  /\ replies' = replies \ {r}
  /\ LET w == r.id[1] IN
     IF pending[w] # None /\ pending[w].id = r.id
     THEN LET s == pending[w].s IN
          /\ pending' = [pending EXCEPT ![w] = None]
          /\ known' = IF r.res.kind \in {"ok", "conflict"}
                      THEN [known EXCEPT ![w][s] = r.res.prefix] ELSE known
          /\ wins' = IF r.res.kind = "ok"
                     THEN wins \cup {<<w, s, p, r.id>> : p \in r.res.first..r.res.last}
                     ELSE wins
     \* A reply to a request the writer abandoned: nobody is listening.
     ELSE UNCHANGED <<pending, known, wins>>
  /\ UNCHANGED <<log, low, cut, used, net, sent, hist>>

\* The store evaluates one request copy atomically, in the contract's order.
Commit(m) ==
  /\ m \in net
  /\ net' = net \ {m}
  /\ LET q == m.req
         s == q.s
         fenced == q.expect.kind # "any"
         Reply(res) == replies' = replies \cup {[id |-> q.id, res |-> res]}
     IN CASE Replays(q) # {} ->
               /\ LET first == CHOOSE f \in Replays(q) : TRUE
                  IN Reply(Ok(log[s], first, first + Len(q.batch) - 1, TRUE))
               /\ UNCHANGED <<log, low, hist>>
          [] Sealed(s) ->
               /\ Reply(SealedRes)
               /\ UNCHANGED <<log, low, hist>>
          [] fenced /\ q.expect.next < low[s] ->
               /\ Reply(ArchivedRes(s))
               /\ UNCHANGED <<log, low, hist>>
          [] fenced /\ \/ q.expect.next # Size(s)
                       \/ q.expect.kind = "prefix" /\ Ghosted(q.expect.prefix) # Ghosted(log[s]) ->
               /\ Reply(Conflict(s))
               /\ UNCHANGED <<log, low, hist>>
          [] OTHER ->
               LET k == Len(q.batch)
                   kept == IF q.batch[1] = "snapshot" THEN Archive(s, Size(s))
                           ELSE [log |-> log[s], low |-> low[s]]
                   first == Len(kept.log)
                   new == [i \in 1..k |-> [wid |-> q.id, uid |-> q.id, i |-> i, k |-> k,
                                           kind |-> q.batch[i], base |-> q.expect.next, ref |-> 0]]
               IN /\ log' = [log EXCEPT ![s] = kept.log \o new]
                  /\ low' = [low EXCEPT ![s] = kept.low]
                  /\ hist' = hist \cup {<<s, first + i - 1, new[i]>> : i \in 1..k}
                  /\ Reply(Ok(kept.log \o new, first, first + k - 1, FALSE))
  /\ UNCHANGED <<cut, known, pending, used, sent, wins>>

\* Reclaim the archived prefix up to `to`, whole appends at a time: positions stay,
\* writeIds go.
Reclaim(s, to) ==
  /\ cut[s] < to /\ to <= low[s]
  /\ log[s][to + 1].i = 1
  /\ ReclaimAllowed(s, to)
  /\ log' = [log EXCEPT ![s] = [p \in 1..Size(s) |->
                IF p <= to THEN [@[p] EXCEPT !.wid = Gone] ELSE @[p]]]
  /\ cut' = [cut EXCEPT ![s] = to]
  /\ UNCHANGED <<low, known, pending, used, net, sent, replies, hist, wins>>

\* redact(s, p): the audit entry lands at the end, sealed or not, once per position.
Redact(s, p) ==
  /\ p < Size(s)
  /\ log[s][p + 1].kind \in {"data", "snapshot"}
  /\ ~IsRedacted(s, p)
  /\ Redactions < MaxRedactions
  /\ LET e == [wid |-> <<"redact", s, p>>, uid |-> <<"redact", s, p>>, i |-> 1, k |-> 1,
               kind |-> "redact", base |-> Size(s), ref |-> p]
     IN /\ log' = [log EXCEPT ![s] = Append(@, e)]
        /\ hist' = hist \cup {<<s, Size(s), e>>}
  /\ UNCHANGED <<low, cut, known, pending, used, net, sent, replies, wins>>

DropRequest(m) ==
  /\ m \in net
  /\ net' = net \ {m}
  /\ UNCHANGED <<log, low, cut, known, pending, used, sent, replies, hist, wins>>

DropReply(r) ==
  /\ r \in replies
  /\ replies' = replies \ {r}
  /\ UNCHANGED <<log, low, cut, known, pending, used, net, sent, hist, wins>>

Next ==
  \/ \E w \in Writers, s \in Streams :
       \/ Read(w, s)
       \/ \E e \in Expects, n \in BatchSizes \cup {0}, seal, archive \in BOOLEAN :
            Invoke(w, s, e, n, seal, archive)
  \/ \E w \in Writers : Abandon(w) \/ \E c \in 2..MaxCopies : Retry(w, c)
  \/ \E m \in net : Commit(m) \/ DropRequest(m)
  \/ \E r \in replies : Deliver(r) \/ DropReply(r)
  \/ \E s \in Streams, to \in 1..MaxLen : Reclaim(s, to)
  \/ \E s \in Streams, p \in 0..(MaxLen - 1) : Redact(s, p)

Spec == Init /\ [][Next]_vars

\* Bounds the model, not the contract.
Bounded == \A s \in Streams : Size(s) <= MaxLen

WriterSymmetry == Permutations(Writers)

-----------------------------------------------------------------------------

\* A committed position holds one entry forever: across retries, archival and reclaim.
PositionImmutable ==
  \A x, y \in hist : x[1] = y[1] /\ x[2] = y[2] => x[3] = y[3]

\* A batch occupies a contiguous range holding exactly its own entries, in order.
AtomicBatch ==
  \A s \in Streams : \A p \in 0..(Size(s) - 1) :
    LET e == log[s][p + 1] IN
    \A j \in 1..e.k :
      /\ p - e.i + j \in 0..(Size(s) - 1)
      /\ log[s][p - e.i + j + 1].wid = e.wid
      /\ log[s][p - e.i + j + 1].i = j

\* One writeId is one append, ever: each of its entries was committed at one position.
AtMostOncePerWriteId ==
  \A x, y \in hist : x[3].wid = y[3].wid /\ x[3].i = y[3].i => x[1] = y[1] /\ x[2] = y[2]

\* An ok to writer w for position p means p holds w's own append.
FenceIdentity ==
  \A x \in wins : x[4][1] = x[1] /\ \E e \in hist : e[1] = x[2] /\ e[2] = x[3] /\ e[3].wid = x[4]

\* Nothing but redactions follows a seal, forever.
SealedIsFinal ==
  \A x \in hist : x[3].kind = "seal" =>
    \A y \in hist : y[1] = x[1] /\ y[2] > x[2] => y[3].kind = "redact"

\* What remains after archiving starts at a snapshot written by a writer that knew exactly
\* the prefix it archived, so it folds to the whole state.
ArchiveIsCovered ==
  \A s \in Streams : low[s] > 0 =>
    /\ low[s] < Size(s)
    /\ log[s][low[s] + 1].kind = "snapshot"
    /\ log[s][low[s] + 1].base = low[s]

\* Only the archived prefix is ever reclaimed.
ReclaimedIsArchived == \A s \in Streams : cut[s] <= low[s]

\* A refusal — conflict, sealed, archived — is never given for a writeId that has landed:
\* replay comes first in the decision order.
NoFalseRefusal ==
  \A r \in replies : r.res.kind \in {"conflict", "sealed", "archived"} =>
    ~\E x \in hist : x[3].wid = r.id

\* The log agrees with history at every retained position, up to the reclaimed writeId.
LogMatchesHist ==
  \A s \in Streams : \A p \in 0..(Size(s) - 1) :
    \E x \in hist : x[1] = s /\ x[2] = p /\
      (log[s][p + 1] = x[3] \/ log[s][p + 1] = [x[3] EXCEPT !.wid = Gone])

-----------------------------------------------------------------------------
\* Reachability: each must be violated, or the invariants above hold vacuously.

NeverSealed == \A s \in Streams : ~Sealed(s)
NeverArchived == \A s \in Streams : low[s] = 0
NeverReclaimed == \A s \in Streams : cut[s] = 0
NeverReplayed == \A r \in replies : r.res.kind = "ok" => ~r.res.replayed
NeverConflicts == \A r \in replies : r.res.kind # "conflict"
NeverArchivedResult == \A r \in replies : r.res.kind # "archived"
NeverRedacted == Redactions = 0

=============================================================================
