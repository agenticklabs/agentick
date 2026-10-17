---
"@agentick/ledger": minor
---

`@agentick/ledger/sqlite`: the SQLite store, on `node:sqlite` (Node 22.13+).
`sqlite(path)` is a file whose data outlives the process; `sqlite(MEMORY)` is
one for tests. One `BEGIN IMMEDIATE` transaction per commit assigns the feed's
positions itself. The file's lineage is a generation kept in the file and
beside it, so a file restored or copied without it forks every partition at
its feed's end; cursors name their generation, so one from a lineage the store
does not know, or from an epoch it has not reached, is `LedgerCursorStale`
from the oldest retained rather than taken at face value (the memory store
now says the same for an unreached epoch). `synchronous` decides the declared
durability (`FULL` → `"host"`, `NORMAL`/`OFF` → `"process"`); stamps and the
reclaim sweep's horizon are held to the monotonic clock's pace within a
handle, and `health()` reports `clockSkewMs` and `stampsAheadMs`. A file
store is `Durable` and `Lossy`, so every suite runs over it; two processes
appending to one file through the compare-and-set is tested.
