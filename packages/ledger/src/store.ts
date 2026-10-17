import type {
  Cursor,
  Entry,
  FeedPage,
  Guarantees,
  Hash,
  Head,
  Limits,
  Partition,
  Seq,
  StoreHealth,
  StreamListing,
  StreamName,
  WriteId,
} from "./contract.js";

/**
 * The store seam: what a backend provides, and nothing it decides. It holds data, makes one
 * write atomic and conditional, and reads consistently; `createLedger` decides everything
 * else. Each obligation names the concern in DESIGN.md it serves. Optional members are
 * optional for a store, never for the contract: the engine polls or refuses in their place.
 * `specs/EngineOverStore.tla` is this seam and the engine over it; `runLedgerStoreConformance`
 * checks an implementation.
 */
export interface LedgerStore extends AsyncDisposable {
  /** A short name for the backend: `"memory"`, `"sqlite"`, `"postgres"`. */
  readonly backend: string;
  readonly partitions: number;
  readonly guarantees: Guarantees;
  readonly limits: Limits;

  /**
   * The partition's current epoch, the stream's head, and, given a `writeId`, its receipt:
   * from one read that observes every commit to the stream that has taken effect, reply
   * received or not (concerns 1, 3, 4). Never served by a standby.
   */
  load(stream: StreamName, writeId?: WriteId): Promise<Loaded>;

  /**
   * Apply `write` if and only if the partition's epoch is `ifHead.epoch` and the stream's
   * head is `(ifHead.next, ifHead.lastHash)` — `next: 0` with `genesis()` names a stream
   * that does not exist — atomically: the head, the entries, the receipt, the archive marker
   * when `head.lowWater` advances, the redaction when `write.redact` is set, and the feed
   * row, together, in one server-side step (concerns 1, 2). Stamp `storedAt` from the store's
   * clock, monotone per partition. `false` means the condition did not hold and nothing was
   * written. Throw `LedgerUnavailable` only when the write certainly did not happen — no copy
   * of it, a driver's retransmit included, reached the store; anything else thrown means it
   * may have.
   */
  commit(stream: StreamName, ifHead: HeadId, write: Write): Promise<boolean>;

  /**
   * The epoch, the head, the hash the slice chains from, and the retained entries in
   * `[from, from + limit)`, read together with the same consistency as `load` (concern 3).
   */
  readStream(stream: StreamName, from: Seq, limit: number): Promise<StreamSlice>;

  /**
   * One page of a partition's feed after `cursor`, one position per entry. The feed may trail
   * commits; it never skips a position a later page would return, keeps each stream in seq
   * order, and places an append that started after another returned at a greater position
   * (concern 3). Scan at most `max(limit, a bound of the store's)` positions and return at
   * most `limit` matches; `next` is one past the last position scanned. `caughtUp` is about
   * sequenced positions and `lagMs` about pending rows.
   *
   * A cursor is the next position to read: one at the feed's end is valid and caught up; one
   * past it, of another partition or store, or in a layout the store never issued, is
   * `LedgerMisuse("invalid-cursor")`; one from an older epoch past the lowest fork recorded
   * since is `LedgerCursorStale` resuming at that fork; one from an epoch the partition has
   * not reached, from a lineage of this store it does not know, or in a layout it once issued
   * and has retired is `LedgerCursorStale` from the oldest retained, since after a restore it
   * is the correct consumers who hold such cursors (concerns 1, 11). `null` is the oldest
   * retained position and is never `trimmed`. Below the oldest retained position, return
   * `trimmed`.
   */
  readPartition(partition: Partition, cursor: Cursor | null, read: FeedRead): Promise<FeedPage>;

  /**
   * The partition's streams in code-point order after `after`, at most `limit` (concern 10):
   * UTF-8 byte order, `compareStreamNames`, never JavaScript's default sort.
   */
  readStreams(
    partition: Partition,
    after: StreamName | null,
    limit: number,
  ): Promise<StreamListing>;

  /** The partitions whose feed has a sequenced position past the given cursor (concern 3). */
  behind(cursors: ReadonlyMap<Partition, Cursor | null>): Promise<Partition[]>;

  /**
   * The cursor after the partition's last sequenced position: `readPartition` from it is empty
   * and caught up until a later commit is sequenced. Every store knows this for free.
   */
  end(partition: Partition): Promise<Cursor>;

  /**
   * Resolve once any cursor is behind, or `signal` aborts (resolve, not reject: the engine
   * rejects with the signal's reason). Arm the notification first, then check the cursors, so
   * a commit between the two is not lost; wake from the sequencer, once per batch (concern 6).
   * Optional: without it the engine polls `behind`.
   */
  wait?(cursors: ReadonlyMap<Partition, Cursor | null>, signal: AbortSignal): Promise<void>;

  /**
   * Move the partition's epoch on and record a fork at the feed's end, so that every commit
   * planned in the old epoch returns `false` and no cursor turns stale: how a router freezes a
   * partition to copy it (concern 1). Optional.
   */
  fence?(partition: Partition): Promise<number>;

  /** The contract's levels, as data (concern 12). A store extends `StoreHealth` with its own. */
  health(): Promise<StoreHealth>;
}

/**
 * A store that can lose history on purpose, for tests: `checkpoint()` marks what a replica
 * would hold, `failover()` promotes it and moves every partition's epoch on. The simulation
 * fails over lossily when a store declares this.
 */
export interface Lossy {
  checkpoint(): void;
  failover(): void;
}

/**
 * A store whose data outlives its handle, for tests: `reopen()` is another handle on the same
 * data, usable beside this one; `loseGeneration()` is what a restore without the backend's
 * generation does (a SQLite file copied without its generation file). The seam suite checks that the
 * data survives a reopen and that a lost generation moves every epoch on.
 */
export interface Durable {
  reopen(): Promise<LedgerStore>;
  loseGeneration(): Promise<void>;
}

/** The identity a commit is conditional on: the world, the length, and the prefix. */
export interface HeadId extends Pick<Head, "next" | "lastHash"> {
  readonly epoch: number;
}

/** One linearizable read of a stream: the world it was read in, and the head (concern 3). */
export interface StreamRead {
  readonly epoch: number;
  /** `null` for a stream never appended to. */
  readonly head: Head | null;
}

export interface Loaded extends StreamRead {
  /** `null` if `writeId` has no append among the retained ones. */
  readonly receipt: Receipt | null;
}

export interface StreamSlice extends StreamRead {
  /**
   * The hash of the entry before `from`: `genesis()` at 0, the anchor at `lowWater`. Below
   * `lowWater` and at or past `next` the engine answers from the head without the slice, so
   * the anchor and `lastHash` respectively will do.
   */
  readonly prevHash: Hash;
  /** Every entry still present in `[from, from + limit)`, archived or not. */
  readonly entries: readonly Entry[];
}

/** The record of one append, kept exactly as long as its entries, scoped to its stream. */
export interface Receipt {
  readonly writeId: WriteId;
  readonly first: Seq;
  readonly last: Seq;
  /** The hash the append was chained after. */
  readonly prevHash: Hash;
  readonly lastHash: Hash;
  /** The digest over the append's frames, computed in `format`: what the append was. */
  readonly digest: Hash;
  readonly format: number;
}

export interface Write {
  readonly partition: Partition;
  /** The head after the write, `bytes` included: the engine accounts, the store records. */
  readonly head: Head;
  readonly entries: readonly NewEntry[];
  readonly receipt: Receipt;
  /** Null the `data` of this position in the same step. */
  readonly redact?: Seq;
}

/** An entry as the engine produces it; the store stamps `storedAt`. */
export type NewEntry = Omit<Entry, "storedAt">;

export interface FeedRead {
  readonly limit: number;
  readonly prefix?: string | undefined;
}
