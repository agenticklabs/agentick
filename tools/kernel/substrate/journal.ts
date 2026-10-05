import type { Journal, JournalRecord, OpRef } from "../runtime/context.ts";
import type { Outcome } from "../runtime/outcome.ts";

export interface JournalEntry extends JournalRecord {
  outcome?: Outcome<unknown>;
}

export class MemoryJournal implements Journal {
  readonly entries: JournalEntry[] = [];

  start(op: OpRef, digest: string): JournalRecord {
    const entry: JournalEntry = { seq: this.entries.length, op, digest };
    this.entries.push(entry);
    return entry;
  }

  end(record: JournalRecord, outcome: Outcome<unknown>): void {
    const entry = this.entries[record.seq];
    if (entry !== record) throw new Error(`journal record ${record.seq} is not from this journal`);
    if (entry.outcome) throw new Error(`journal record ${record.seq} already ended`);
    entry.outcome = outcome;
  }
}
