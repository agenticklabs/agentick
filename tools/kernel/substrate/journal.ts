import type { Journal, JournalRecord, OpRef } from "../runtime/context.ts";
import type { Outcome } from "../runtime/outcome.ts";

export interface JournalEntry extends JournalRecord {
  outcome?: Outcome<unknown>;
}

export interface JournalFilter {
  readonly prefix?: string;
  readonly executionId?: string;
}

const matches = (entry: JournalEntry, filter: JournalFilter): boolean =>
  (filter.prefix === undefined || entry.op.name.startsWith(filter.prefix)) &&
  (filter.executionId === undefined || entry.executionId === filter.executionId);

export class MemoryJournal implements Journal {
  readonly entries: JournalEntry[] = [];
  readonly #tails = new Set<(entry: JournalEntry) => void>();

  start(op: OpRef, digest: string, executionId?: string): JournalRecord {
    const entry: JournalEntry = {
      seq: this.entries.length,
      op,
      digest,
      startedAt: Date.now(),
      ...(executionId === undefined ? {} : { executionId }),
    };
    this.entries.push(entry);
    for (const tail of this.#tails) tail(entry);
    return entry;
  }

  end(record: JournalRecord, outcome: Outcome<unknown>): void {
    const entry = this.entries[record.seq];
    if (entry !== record) throw new Error(`journal record ${record.seq} is not from this journal`);
    if (entry.outcome) throw new Error(`journal record ${record.seq} already ended`);
    entry.outcome = outcome;
  }

  read(filter: JournalFilter = {}): JournalEntry[] {
    return this.entries.filter((entry) => matches(entry, filter));
  }

  /** Records started after the call, until the stream is cancelled. */
  tail(filter: JournalFilter = {}): ReadableStream<JournalEntry> {
    let forward: (entry: JournalEntry) => void;
    return new ReadableStream({
      start: (controller) => {
        forward = (entry) => {
          if (matches(entry, filter)) controller.enqueue(entry);
        };
        this.#tails.add(forward);
      },
      cancel: () => void this.#tails.delete(forward),
    });
  }

  lookupTerminal(opId: string): Outcome<unknown> | undefined {
    return this.entries.find((entry) => entry.op.id === opId)?.outcome;
  }

  findOrphaned(olderThanMs = 0): JournalEntry[] {
    const cutoff = Date.now() - olderThanMs;
    return this.entries.filter((entry) => !entry.outcome && entry.startedAt <= cutoff);
  }
}
