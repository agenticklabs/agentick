import type { OpRef } from "../runtime/context.ts";
import type { Outcome } from "../runtime/outcome.ts";
import { WriteFailed } from "@agentick/spec";

/** Where a record was started: the context's scope address and, inside a drive, its execution. */
export interface JournalScope {
  readonly address?: string;
  readonly executionId?: string;
}

export interface JournalRecord extends JournalScope {
  readonly seq: number;
  readonly op: OpRef;
  readonly digest: string;
  readonly startedAt: number;
}

export interface JournalEntry extends JournalRecord {
  outcome?: Outcome<unknown>;
}

export interface JournalFilter {
  readonly prefix?: string;
  readonly executionId?: string;
}

export interface JournalView {
  read(filter?: JournalFilter): JournalEntry[];
  /** Records started after the call, until the stream is cancelled. */
  tail(filter?: JournalFilter): ReadableStream<JournalEntry>;
}

/** Append-only operation records: the audit, not the checkpoint. */
export interface Journal {
  start(op: OpRef, digest: string, scope?: JournalScope): JournalRecord;
  end(record: JournalRecord, outcome: Outcome<unknown>): void;
  /** The records started at `scope.address` or below it; one log, nothing to tear down. */
  scoped(scope: { readonly address: string }): JournalView;
}

type Within = (entry: JournalEntry) => boolean;

const matches = (entry: JournalEntry, filter: JournalFilter): boolean =>
  (filter.prefix === undefined || entry.op.name.startsWith(filter.prefix)) &&
  (filter.executionId === undefined || entry.executionId === filter.executionId);

export class MemoryJournal implements Journal, JournalView {
  readonly entries: JournalEntry[] = [];
  readonly #tails = new Set<(entry: JournalEntry) => void>();

  start(op: OpRef, digest: string, scope: JournalScope = {}): JournalRecord {
    const entry: JournalEntry = { seq: this.entries.length, op, digest, startedAt: Date.now() };
    Object.assign(entry, scope);
    this.entries.push(entry);
    for (const tail of this.#tails) tail(entry);
    return entry;
  }

  end(record: JournalRecord, outcome: Outcome<unknown>): void {
    const entry = this.entries[record.seq];
    if (entry !== record) {
      throw new WriteFailed({ cause: `journal record ${record.seq} is not from this journal` });
    }
    if (entry.outcome)
      throw new WriteFailed({ cause: `journal record ${record.seq} already ended` });
    entry.outcome = outcome;
  }

  scoped({ address }: { readonly address: string }): JournalView {
    const within: Within = (entry) =>
      entry.address === address || (entry.address?.startsWith(`${address}/`) ?? false);
    return {
      read: (filter) => this.#read(filter, within),
      tail: (filter) => this.#tail(filter, within),
    };
  }

  read(filter: JournalFilter = {}): JournalEntry[] {
    return this.#read(filter, () => true);
  }

  tail(filter: JournalFilter = {}): ReadableStream<JournalEntry> {
    return this.#tail(filter, () => true);
  }

  lookupTerminal(opId: string): Outcome<unknown> | undefined {
    return this.entries.find((entry) => entry.op.id === opId)?.outcome;
  }

  findOrphaned(olderThanMs = 0): JournalEntry[] {
    const cutoff = Date.now() - olderThanMs;
    return this.entries.filter((entry) => !entry.outcome && entry.startedAt <= cutoff);
  }

  #read(filter: JournalFilter = {}, within: Within): JournalEntry[] {
    return this.entries.filter((entry) => within(entry) && matches(entry, filter));
  }

  #tail(filter: JournalFilter = {}, within: Within): ReadableStream<JournalEntry> {
    let forward: (entry: JournalEntry) => void;
    return new ReadableStream({
      start: (controller) => {
        forward = (entry) => {
          if (within(entry) && matches(entry, filter)) controller.enqueue(entry);
        };
        this.#tails.add(forward);
      },
      cancel: () => void this.#tails.delete(forward),
    });
  }
}
