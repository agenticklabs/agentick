# @agentick/journal-ledger

An `OperationJournal` over [`@agentick/ledger`](../ledger). The durable journal ADR 109 asks for: a
memoized operation's terminal survives the process, so a re-driven execution replays the tool call
and the model turn it already finished instead of running them again.

```ts
import { createLedger } from "@agentick/ledger";
import { sqlite } from "@agentick/ledger/sqlite";
import { createLedgerJournal } from "@agentick/journal-ledger";

const journal = createLedgerJournal(createLedger(sqlite("./journal.sqlite")), { ownsLedger: true });

const app = await createApp(<Agent />, { journal });
```

## What it writes

One stream per operation, `op/<opId>`. Each phase is one entry, appended under the writeId
`<opId>:<phase>`, so a redelivered phase replays instead of duplicating, and the same phase with
other content is dropped: the first one stands, as it does in `MemoryJournal`. The terminal seals
the stream. `lookupTerminal(opId)` is one head read of that stream, from any process over the
same store. An event with no operation lands in `journal/events`.

It declares `keeps: "memoized"`, and the operation runner honours that: only operations marked
`memoized`, the ones a re-run can replay, reach it. A phase before the terminal is stored as a
marker without its payload, since the input is on the bus and a memo never reads it back. The
terminal's result is stored intact and must be JSON; one that is not fails the append, and the
operation with it, loudly. Its error is stored as far as it can be read.

## Reads

`readByQuery`, `tail` and `read` walk the ledger's feed: every partition a page per round, each
round ordered by the store's clock. Within one stream the order is the feed's; across streams in
different partitions it is `storedAt`. A one-partition store gives the journal a total order.
`findOrphaned` is a fold over the same walk. None of these has a caller in the framework today;
they exist for the conformance suite and for an operator.

## Retention

The ledger reclaims archived entries after its retention, and this journal archives nothing yet,
so a memo lives as long as its store. That is the right default for a journal whose job is
replay, and the wrong one at scale: retiring an operation's stream once its execution has ended is
the next change here.

## Verified by

`src/__tests__/conformance.spec.ts` runs `runJournalConformance` over the memory store with one
and four partitions and over SQLite in memory. `src/__tests__/journal-ledger.spec.ts` replays a
memoized operation through a second runner over the same store, checks the terminal seals its
stream, that a non-memoized operation leaves nothing under the memoized policy, that a non-JSON
payload fails the append, and that a terminal written through one SQLite handle is found through
the next.
