import {
  LedgerCursorStale,
  LedgerMisuse,
  LedgerUnavailable,
  type Cursor,
  type Entry,
  type FeedPage,
  type Head,
  type Limits,
  type Partition,
  type StoreHealth,
  type StreamListing,
  type StreamName,
} from "./contract.js";
import { FORMAT, genesis } from "./chain.js";
import { copyHead, isHead } from "./head.js";
import { DEFAULT_LIMITS } from "./limits.js";
import { compareStreamNames } from "./names.js";
import { partitionOf } from "./partition.js";
import type { LedgerStore, Lossy, Receipt } from "./store.js";

export interface MemoryOptions {
  /** Default 256. */
  readonly partitions?: number;
  readonly limits?: Partial<Limits>;
  /** Milliseconds; default forever. */
  readonly retention?: number;
  /** The store clock; default `Date.now`. */
  readonly now?: () => number;
  /** Default: a fresh random id. */
  readonly storeId?: string;
}

export interface MemoryStore extends LedgerStore, Lossy {
  readonly epoch: ReadonlyArray<number>;
  fence(partition: Partition): Promise<number>;
}

interface Stream {
  readonly partition: Partition;
  head: Head;
  /** By seq; a reclaimed position is empty. */
  entries: (Entry | undefined)[];
  receipts: Map<string, Receipt>;
  /** Each archive's low-water mark and when it was set: reclaimable after `retention`. */
  archives: { readonly below: number; readonly at: number }[];
}

interface Feed {
  /** Positions below this are trimmed. */
  base: number;
  rows: Entry[];
  /** The store clock at the last commit: `storedAt` is monotone per partition. */
  lastAt: number;
}

interface State {
  readonly streams: Map<StreamName, Stream>;
  readonly feeds: Feed[];
}

interface DecodedCursor {
  readonly version: number;
  readonly storeId: string;
  readonly partition: Partition;
  readonly epoch: number;
  readonly at: number;
}

const CURSOR_VERSION = 1;
const SCHEMA = "memory/1";

/**
 * A ledger store in process memory: the reference store. A commit is one synchronous step,
 * so it is atomic and conditional by construction; the feed's positions are assigned in
 * commit order, so a later append always sorts after an earlier one. Nothing it hands out
 * aliases what it holds, and nothing outlives the process. The reclaim sweep runs on the
 * store's own calls once something is due, whichever stream the call touches.
 */
export function memory({
  partitions = 256,
  limits,
  retention = Number.POSITIVE_INFINITY,
  now = Date.now,
  storeId = crypto.randomUUID(),
}: MemoryOptions = {}): MemoryStore {
  if (!Number.isSafeInteger(partitions) || partitions < 1) {
    throw new RangeError("partitions is a positive safe integer");
  }
  const epochs: number[] = Array.from({ length: partitions }, () => 0);
  let state = empty(partitions);
  let replica = empty(partitions);
  /** Per partition, the feed length that survived the end of each past epoch. */
  const forks: number[][] = Array.from({ length: partitions }, () => []);
  const waiters = new Set<{
    readonly partitions: ReadonlySet<Partition>;
    readonly wake: () => void;
  }>();
  const closed = new AbortController();
  let nextDue = Number.POSITIVE_INFINITY;
  let sweptAt: number | null = null;

  const assertOpen = (): void => {
    if (closed.signal.aborted) throw new LedgerUnavailable("the memory store is closed");
  };

  const reclaimArchived = (stream: Stream, horizon: number): void => {
    while (stream.archives[0] && stream.archives[0].at <= horizon) {
      const { below } = stream.archives.shift()!;
      for (let seq = 0; seq < below; seq++) stream.entries[seq] = undefined;
      for (const [writeId, receipt] of stream.receipts)
        if (receipt.last < below) stream.receipts.delete(writeId);
    }
  };

  /** Trim by position: the horizon selects a position, and nothing below the newest retained one is missing. */
  const trimFeed = (feed: Feed, horizon: number): void => {
    while (feed.rows.length > 0 && feed.rows[0]!.storedAt <= horizon) {
      feed.rows.shift();
      feed.base++;
    }
  };

  const earliestDue = (): number =>
    Math.min(
      ...[...state.streams.values()].map((s) => (s.archives[0]?.at ?? Infinity) + retention),
      ...state.feeds.map((f) => (f.rows[0]?.storedAt ?? Infinity) + retention),
    );

  /** Reclaims and trims everything due, on any call, once the earliest due time has come. */
  const sweep = (): void => {
    const at = now();
    if (at < nextDue) return;
    const horizon = at - retention;
    for (const stream of state.streams.values()) reclaimArchived(stream, horizon);
    for (const feed of state.feeds) trimFeed(feed, horizon);
    nextDue = earliestDue();
    sweptAt = at;
  };

  const reclaimBacklog = (): number => {
    const horizon = now() - retention;
    let due = 0;
    for (const stream of state.streams.values())
      due += stream.archives.filter((archive) => archive.at <= horizon).length;
    return due;
  };

  const encodeCursor = (partition: Partition, at: number): Cursor =>
    `${CURSOR_VERSION}:${storeId}:${partition}:${epochs[partition]}:${at}` as Cursor;

  const decodeCursor = (cursor: Cursor): DecodedCursor | undefined => {
    const parts = /^(\d+):([^:]+):(\d+):(\d+):(0|[1-9]\d*)$/.exec(cursor);
    if (!parts) return undefined;
    const [, version, id, partition, epoch, at] = parts;
    return {
      version: Number(version),
      storeId: id!,
      partition: Number(partition),
      epoch: Number(epoch),
      at: Number(at),
    };
  };

  /** The smallest feed length that survived every failover since epoch `from`. */
  const forkSince = (partition: Partition, from: number): number =>
    Math.min(...forks[partition]!.slice(from));

  const positionOf = (cursor: Cursor | null, partition: Partition): number => {
    const feed = state.feeds[partition]!;
    if (cursor === null) return feed.base;
    const invalid = () =>
      new LedgerMisuse(
        "invalid-cursor",
        `${cursor} is not a cursor of partition ${partition} of this store`,
        { partition },
      );
    const decoded = decodeCursor(cursor);
    if (!decoded || decoded.storeId !== storeId || decoded.partition !== partition) throw invalid();
    if (decoded.version !== CURSOR_VERSION) {
      throw new LedgerCursorStale(
        `${cursor}: a cursor of an older layout`,
        encodeCursor(partition, feed.base),
        { partition },
      );
    }
    const { epoch, at } = decoded;
    if (!Number.isSafeInteger(at)) throw invalid();
    if (epoch > epochs[partition]!) {
      throw new LedgerCursorStale(
        `${cursor}: an epoch this partition has not reached`,
        encodeCursor(partition, feed.base),
        { partition, epoch: epochs[partition] },
      );
    }
    if (epoch < epochs[partition]!) {
      const fork = forkSince(partition, epoch);
      if (at > fork) {
        throw new LedgerCursorStale(
          `${cursor}: positions from ${fork} were lost in a failover`,
          encodeCursor(partition, fork),
          { partition, epoch: epochs[partition] },
        );
      }
    }
    if (at > feed.base + feed.rows.length) throw invalid();
    return at;
  };

  const partitionsBehind = (cursors: ReadonlyMap<Partition, Cursor | null>): Partition[] =>
    [...cursors].flatMap(([partition, cursor]) => {
      const feed = state.feeds[partition]!;
      return positionOf(cursor, partition) < feed.base + feed.rows.length ? [partition] : [];
    });

  /** Every epoch in `which` moves on, with the feed's current length recorded as the fork. */
  const moveOn = (which: readonly Partition[]): void => {
    for (const partition of which) {
      const feed = state.feeds[partition]!;
      forks[partition]![epochs[partition]!] = feed.base + feed.rows.length;
      epochs[partition]!++;
    }
  };

  const epochOf = (name: StreamName, stream: Stream | undefined): number =>
    epochs[stream?.partition ?? partitionOf(name, partitions)]!;

  const redactInPlace = (name: StreamName, stream: Stream, feed: Feed, seq: number): void => {
    const redacted = stream.entries[seq];
    if (!redacted) return;
    const nulled = { ...redacted, data: null };
    stream.entries[seq] = nulled;
    const row = feed.rows.findIndex((entry) => entry.stream === name && entry.seq === seq);
    if (row >= 0) feed.rows[row] = nulled;
  };

  return {
    backend: "memory",
    partitions,
    guarantees: {
      storeId,
      durability: "memory",
      retention,
      formats: { reads: [FORMAT], writes: FORMAT },
    },
    limits: { ...DEFAULT_LIMITS, ...limits },

    get epoch() {
      return [...epochs];
    },

    checkpoint() {
      replica = image(state);
    },

    failover() {
      state = image(replica);
      nextDue = earliestDue();
      moveOn(Array.from({ length: partitions }, (_, p) => p));
    },

    async fence(partition) {
      assertOpen();
      moveOn([partition]);
      return epochs[partition]!;
    },

    async load(name, writeId) {
      assertOpen();
      sweep();
      const stream = state.streams.get(name);
      const receipt = writeId === undefined ? undefined : stream?.receipts.get(writeId);
      return {
        epoch: epochOf(name, stream),
        head: stream ? copyHead(stream.head) : null,
        receipt: receipt ? copyReceipt(receipt) : null,
      };
    },

    async commit(name, ifHead, write) {
      assertOpen();
      sweep();
      const stream = state.streams.get(name);
      const partition = stream?.partition ?? write.partition;
      if (ifHead.epoch !== epochs[partition] || !isHead(stream?.head ?? null, ifHead)) return false;

      const feed = state.feeds[partition]!;
      const at = Math.max(now(), feed.lastAt);
      feed.lastAt = at;
      const head = copyHead(write.head);
      const target: Stream = stream ?? {
        partition,
        head,
        entries: [],
        receipts: new Map(),
        archives: [],
      };
      if (head.lowWater > target.head.lowWater) {
        target.archives.push({ below: head.lowWater, at });
        nextDue = Math.min(nextDue, at + retention);
      }
      target.head = head;
      target.receipts.set(write.receipt.writeId, copyReceipt(write.receipt));
      if (write.redact !== undefined) redactInPlace(name, target, feed, write.redact);
      for (const entry of write.entries) {
        const stored = copyEntry({ ...entry, storedAt: at });
        target.entries[stored.seq] = stored;
        feed.rows.push(stored);
      }
      if (write.entries.length > 0) nextDue = Math.min(nextDue, at + retention);
      state.streams.set(name, target);
      for (const waiter of waiters) if (waiter.partitions.has(partition)) waiter.wake();
      return true;
    },

    async readStream(name, from, limit) {
      assertOpen();
      sweep();
      const stream = state.streams.get(name);
      const entries = (stream?.entries.slice(from, from + limit) ?? []).filter(
        (entry) => entry !== undefined,
      );
      const before = from > 0 ? stream?.entries[from - 1] : undefined;
      const prevHash =
        from === 0
          ? genesis()
          : before
            ? before.hash.slice()
            : (stream?.head.anchor.slice() ?? genesis());
      return {
        epoch: epochOf(name, stream),
        head: stream ? copyHead(stream.head) : null,
        prevHash,
        entries: entries.map(copyEntry),
      };
    },

    async readPartition(partition, cursor, { limit, prefix }): Promise<FeedPage> {
      assertOpen();
      sweep();
      const feed = state.feeds[partition]!;
      let at = positionOf(cursor, partition);
      if (at < feed.base) return { kind: "trimmed", from: encodeCursor(partition, feed.base) };
      const end = feed.base + feed.rows.length;
      const entries: Entry[] = [];
      while (at < end && entries.length < limit) {
        const entry = feed.rows[at++ - feed.base]!;
        if (prefix === undefined || entry.stream.startsWith(prefix)) entries.push(copyEntry(entry));
      }
      return {
        kind: "entries",
        entries,
        next: encodeCursor(partition, at),
        caughtUp: at === end,
        lagMs: 0,
      };
    },

    async readStreams(partition, after, limit): Promise<StreamListing> {
      assertOpen();
      sweep();
      const names = [...state.streams]
        .filter(
          ([name, stream]) =>
            stream.partition === partition &&
            (after === null || compareStreamNames(name, after) > 0),
        )
        .map(([name]) => name)
        .sort(compareStreamNames);
      return { names: names.slice(0, limit), atEnd: names.length <= limit };
    },

    async behind(cursors) {
      assertOpen();
      sweep();
      return partitionsBehind(cursors);
    },

    async end(partition) {
      assertOpen();
      sweep();
      const feed = state.feeds[partition]!;
      return encodeCursor(partition, feed.base + feed.rows.length);
    },

    // Arm, then check: a commit between the two wakes the waiter it would otherwise miss.
    wait(cursors, signal) {
      return new Promise((resolve, reject) => {
        const waiter = { partitions: new Set(cursors.keys()), wake: () => done() };
        const done = () => {
          waiters.delete(waiter);
          signal.removeEventListener("abort", done);
          closed.signal.removeEventListener("abort", done);
          resolve();
        };
        waiters.add(waiter);
        signal.addEventListener("abort", done);
        closed.signal.addEventListener("abort", done);
        try {
          if (signal.aborted || closed.signal.aborted || partitionsBehind(cursors).length > 0)
            done();
        } catch (error) {
          waiters.delete(waiter);
          reject(error as Error);
        }
      });
    },

    async health(): Promise<StoreHealth> {
      assertOpen();
      return {
        epoch: new Map(epochs.map((epoch, partition) => [partition, epoch])),
        partitions: new Map(
          state.feeds.map((feed, partition) => [
            partition,
            { pending: 0, lagMs: 0, sequencedAt: feed.lastAt },
          ]),
        ),
        reclaimBacklog: reclaimBacklog(),
        sweptAt,
        schema: SCHEMA,
      };
    },

    async [Symbol.asyncDispose]() {
      closed.abort();
    },
  };
}

const empty = (partitions: number): State => ({
  streams: new Map(),
  feeds: Array.from({ length: partitions }, () => ({ base: 0, rows: [], lastAt: 0 })),
});

/** Entries and receipts are never mutated in place, so copying the containers is enough. */
const image = (state: State): State => ({
  streams: new Map(
    [...state.streams].map(([name, stream]) => [
      name,
      {
        partition: stream.partition,
        head: stream.head,
        entries: [...stream.entries],
        receipts: new Map(stream.receipts),
        archives: [...stream.archives],
      },
    ]),
  ),
  feeds: state.feeds.map((feed) => ({
    base: feed.base,
    rows: [...feed.rows],
    lastAt: feed.lastAt,
  })),
});

const copyReceipt = (receipt: Receipt): Receipt => ({
  ...receipt,
  prevHash: new Uint8Array(receipt.prevHash),
  lastHash: new Uint8Array(receipt.lastHash),
  digest: new Uint8Array(receipt.digest),
});

const copyEntry = (entry: Entry): Entry => ({
  ...entry,
  data: entry.data && new Uint8Array(entry.data),
  meta: entry.meta && new Uint8Array(entry.meta),
  dataHash: new Uint8Array(entry.dataHash),
  hash: new Uint8Array(entry.hash),
});
