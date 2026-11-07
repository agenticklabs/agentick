import { describe } from "vitest";
import { createLedger, memory } from "@agentick/ledger";
import { MEMORY, sqlite } from "@agentick/ledger/sqlite";
import { runJournalConformance } from "@agentick/spec-conformance";
import { createLedgerJournal } from "../index.js";

describe("LedgerJournal — conformance over the memory store, one partition", () => {
  runJournalConformance(() =>
    createLedgerJournal(createLedger(memory({ partitions: 1 })), { ownsLedger: true }),
  );
});

describe("LedgerJournal — conformance over the memory store, four partitions", () => {
  runJournalConformance(() =>
    createLedgerJournal(createLedger(memory({ partitions: 4 })), { ownsLedger: true }),
  );
});

describe("LedgerJournal — conformance over SQLite in memory", () => {
  runJournalConformance(() =>
    createLedgerJournal(createLedger(sqlite(MEMORY, { sweepIntervalMs: 0 })), {
      ownsLedger: true,
    }),
  );
});
