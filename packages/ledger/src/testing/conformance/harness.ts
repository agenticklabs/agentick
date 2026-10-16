import { afterEach, beforeEach, expect } from "vitest";

import type {
  AppendRequest,
  AppendResult,
  Cursor,
  Entry,
  Ledger,
  Partition,
} from "../../contract.js";
import { partitionOf } from "../../partition.js";
import { drainFeed, entriesPage, eventually } from "../shared.js";

type Ok = Extract<AppendResult, { kind: "ok" }>;

/** One ledger per test, and the reads every section needs. */
export interface Harness {
  readonly ledger: () => Ledger;
  readonly make: () => Promise<Ledger>;
  ok(stream: string, request: AppendRequest): Promise<Ok>;
  /** Every retained entry of a stream. */
  entriesOf(stream: string): Promise<Entry[]>;
  partitionFor(stream: string): Partition;
  /** The feed's entries of one stream, once the feed holds every position the stream's head has. */
  feedOf(stream: string, prefix?: string, limit?: number): Promise<Entry[]>;
  /** A cursor at the end of the partition's feed, once it has caught up. */
  caughtUp(partition: Partition): Promise<Cursor>;
}

export function harness(makeLedger: () => Ledger | Promise<Ledger>): Harness {
  let ledger: Ledger;
  beforeEach(async () => {
    ledger = await makeLedger();
  });
  afterEach(() => ledger[Symbol.asyncDispose]());

  const h: Harness = {
    ledger: () => ledger,
    make: async () => makeLedger(),
    async ok(stream, request) {
      const result = await ledger.append(stream, request);
      if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
      return result;
    },
    async entriesOf(stream) {
      const page = await ledger.read(stream, 0, 10_000);
      if (page.kind !== "entries") throw new Error(`${stream} is archived`);
      return [...page.entries];
    },
    partitionFor: (stream) => partitionOf(stream, ledger.partitions),
    feedOf: (stream, prefix, limit = 1000) =>
      eventually(async () => {
        const { entries } = await drainFeed((cursor) =>
          ledger.readAll(h.partitionFor(stream), cursor, { limit, prefix }),
        );
        const seen = entries.filter((e) => e.stream === stream);
        const next = (await ledger.info(stream))?.next ?? 0;
        const expected = prefix === undefined || stream.startsWith(prefix) ? next : 0;
        expect(seen.length, `${stream}: feed has caught up`).toBe(expected);
        return seen;
      }),
    caughtUp: (partition) =>
      eventually(async () => {
        const page = entriesPage(await ledger.readAll(partition, null, { limit: 10_000 }));
        expect(page.caughtUp).toBe(true);
        return page.next;
      }),
  };
  return h;
}
