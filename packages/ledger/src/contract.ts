/**
 * The ledger contract: streams of immutable entries, appended under a per-stream fence.
 *
 * Guarantees, for every store:
 *   - Per stream: positions are dense from 0, and a committed position holds one entry for
 *     as long as the epoch it was written in lasts (see `Guarantees.durability`).
 *   - Per append: all entries land contiguously or none do; within a stream, one writeId is
 *     one append, for as long as its entries are retained.
 *   - Per partition: the feed never passes an entry it did not deliver, delivers each
 *     stream's entries in seq order, and places an append that started after another
 *     returned at a greater position, until `Guarantees.retention` has elapsed since sequencing.
 *   - Nothing else: no order across partitions, no atomicity across appends.
 *
 * A stream is a bounded, single-writer-at-a-time object; scale is the number of streams.
 * `DESIGN.md` states the concerns this contract serves; `specs/Ledger.tla` is the contract as
 * a state machine, and `@agentick/ledger/testing` is its executable form. Misuse is reported
 * through the returned promise, before any I/O.
 */

// --- The contract's own shape: these only ever widen (DESIGN.md §What is hard-coded). -----

/** Stream names: well-formed UTF-8, no NUL, at most this many bytes. */
export const NAME_BYTES_MAX = 512;
/** WriteIds: well-formed UTF-8, no NUL, at most this many bytes. */
export const WRITE_ID_BYTES_MAX = 255;
/** Entry types: printable ASCII, at most this many bytes. */
export const TYPE_BYTES_MAX = 255;
/** SHA-256. */
export const HASH_BYTES = 32;
/** Names, types and writeIds starting with this belong to the ledger. */
export const RESERVED_PREFIX = "$";
/** The type of the entry `seal` appends: nothing but redactions follow it. */
export const SEAL = "$seal";
/** The type of the entry `redact` appends: the audit of a redaction, the one entry a seal admits. */
export const REDACT = "$redact";
/**
 * The one reserved type a caller may write: the first entry of an `archivePrior` append, a
 * snapshot of the prefix it archives. What a snapshot holds is the layer's; the kernel keeps
 * the position and marks it `snapshot`.
 */
export const SNAPSHOT = "$snapshot";

/** Well-formed UTF-8, no NUL, 1–`NAME_BYTES_MAX` bytes. Names starting with `$` are reserved. */
export type StreamName = string;

/** Position within a stream, from 0. A safe integer. */
export type Seq = number;

/** 32-byte SHA-256 digest. */
export type Hash = Uint8Array;

/**
 * Caller-generated, 1–`WRITE_ID_BYTES_MAX` bytes of well-formed UTF-8 without NUL, not
 * starting with `$`, unique per logical append to a stream, and reused verbatim on every retry
 * of it. It decides "did my append land", so it is derived from the identity of the attempt,
 * never from content.
 */
export type WriteId = string;

/** An entry as proposed. `type`: printable ASCII, 1–`TYPE_BYTES_MAX` bytes, not starting with `$`. */
export interface Proposed {
  readonly type: string;
  /** Any byte view (`Uint8Array`, `Buffer`, …); copied at the call. */
  readonly data: Uint8Array;
  readonly meta?: Uint8Array;
}

export interface Entry {
  readonly stream: StreamName;
  readonly seq: Seq;
  readonly type: string;
  /** `null` once redacted; `dataHash` still proves what was there. */
  readonly data: Uint8Array | null;
  /** `null` when absent. Never redacted: keep anything erasable in `data`. */
  readonly meta: Uint8Array | null;
  readonly dataHash: Hash;
  /** The integrity chain (see `chain.ts`). Detects corruption, not tampering. */
  readonly hash: Hash;
  /** The chain format the entry was written under: its stream's. */
  readonly format: number;
  readonly writeId: WriteId;
  /** The first entry of an `archivePrior` append: a fold may restart here. */
  readonly snapshot: boolean;
  /** Store clock at commit, in epoch milliseconds. Not an order; keep logical time in `data`. */
  readonly storedAt: number;
}

/**
 * What the caller believes about the stream. `{ next: 0 }` is "the stream does not exist".
 * `lastHash` makes the fence compare the caller's belief about the whole prefix, not only
 * its length. `"any"` appends at the end without a fence.
 */
export type Expect = { readonly next: Seq; readonly lastHash?: Hash } | "any";

export interface AppendRequest {
  readonly expect: Expect;
  /** Empty only when `seal` is set. */
  readonly entries: readonly Proposed[];
  readonly writeId: WriteId;
  /** End the batch with a `SEAL` entry: every later append returns `sealed`, except a redaction. */
  readonly seal?: boolean;
  /**
   * Archive every position before this append's first entry, which must be a snapshot of
   * the prefix the fence names: what remains folds to the whole state. Needs a fence.
   */
  readonly archivePrior?: boolean;
}

export interface AppendOptions<Trace = unknown> {
  /** Withdraws the append while it is queued; one already sent to the store settles. */
  readonly signal?: AbortSignal;
  /** Handed, uninterpreted, to every observed event of this call: the span a tracer parents under. */
  readonly trace?: Trace;
}

export type AppendResult =
  | {
      readonly kind: "ok";
      readonly first: Seq;
      readonly last: Seq;
      /** `last + 1`. With `lastHash`, the fence for the caller's next append. */
      readonly next: Seq;
      readonly lastHash: Hash;
      /** The partition's epoch the append landed in. */
      readonly epoch: number;
      /** An earlier call with this writeId landed; the positions are its. */
      /**
       * An earlier call with this writeId landed it. Best effort once a commit of this call
       * was left with an unknown outcome: a landing found then is reported as this call's.
       */
      readonly replayed: boolean;
      /** The stream's retained bytes now. */
      readonly bytes: number;
      /** The stream passed a soft limit: time to continue as a new stream. */
      readonly nearLimit: boolean;
    }
  | {
      readonly kind: "conflict";
      readonly next: Seq;
      readonly lastHash: Hash;
      readonly epoch: number;
    }
  | { readonly kind: "sealed"; readonly next: Seq; readonly lastHash: Hash; readonly epoch: number }
  | { readonly kind: "archived"; readonly lowWater: Seq; readonly anchor: Hash }
  | { readonly kind: "too-large"; readonly limit: keyof Limits; readonly max: number };

export type RedactResult =
  /** The data is nulled and the audit entry sits at `audit`. */
  | { readonly kind: "redacted"; readonly audit: Seq; readonly epoch: number }
  /** The data was already null; nothing was written. */
  | { readonly kind: "already"; readonly epoch: number }
  /** The entry was reclaimed after archiving: there is nothing left to null, and no audit is written. */
  | { readonly kind: "reclaimed"; readonly lowWater: Seq; readonly epoch: number };

/** What a stream is, apart from its entries. */
export interface Head {
  readonly next: Seq;
  readonly lastHash: Hash;
  readonly lowWater: Seq;
  /** The hash at `lowWater - 1`: what the retained entries chain from. */
  readonly anchor: Hash;
  readonly sealed: boolean;
  /** Retained payload bytes: `data` and `meta` at or past `lowWater`, less what redaction nulled. */
  readonly bytes: number;
  /** The chain format, fixed when the stream was created. */
  readonly format: number;
}

/** Where an append with a given writeId landed. */
export interface Landed {
  readonly first: Seq;
  readonly last: Seq;
  readonly lastHash: Hash;
}

export interface StreamInfo extends Head {
  /** The partition's epoch at this read; a lossy failover, restore or handoff moves it on. */
  readonly epoch: number;
}

export type StreamPage =
  | {
      readonly kind: "entries";
      readonly entries: readonly Entry[];
      /** Where the next page starts. Never past the stream's end. */
      readonly next: Seq;
      /** No entries existed past `next` when this page was read. */
      readonly atHead: boolean;
    }
  | { readonly kind: "archived"; readonly lowWater: Seq; readonly anchor: Hash };

/** `0 .. partitions - 1`. Fixed for the life of a store. */
export type Partition = number;

/**
 * Opaque, resumable, scoped to one partition of one store: the next position to read, in the
 * layout, store and epoch it was issued in. Never order, compare or construct cursors.
 */
export type Cursor = string & { readonly __cursor: unique symbol };

export type FeedPage =
  | {
      readonly kind: "entries";
      readonly entries: readonly Entry[];
      /** Advances even when `entries` is empty, so a filtered reader makes progress. */
      readonly next: Cursor;
      /** No sequenced position past `next` existed when this page was read. */
      readonly caughtUp: boolean;
      /** Age of the oldest committed row not yet sequenced into this partition's feed; 0 when none. */
      readonly lagMs: number;
    }
  /**
   * The cursor is older than the feed's retention. What lay before `from` is gone: a
   * projection that continues from `from` is missing it, and rebuilds or marks itself partial.
   */
  | { readonly kind: "trimmed"; readonly from: Cursor };

export interface FeedQuery {
  /** Default 100. */
  readonly limit?: number;
  /** Only streams whose name starts with this. A category is the prefix `category + "/"`. */
  readonly prefix?: string;
}

/** Names in code-point order (UTF-8 byte order; `compareStreamNames`), never JavaScript's default sort. */
export interface StreamListing {
  readonly names: readonly StreamName[];
  /** No stream of the partition sorts after the last name. */
  readonly atEnd: boolean;
}

/** What a store guarantees. A declaration, not a setting. */
export interface Guarantees {
  /** Chosen once when the store was created; names it in every cursor. */
  readonly storeId: string;
  /**
   * The largest failure an `ok` survives: `memory` none; `process` the process exiting;
   * `host` the host losing power, with the data on its own disk; `failover` the host being
   * lost, with a replica holding the data. A store that cannot detect that it lost history
   * declares at most `host`.
   */
  readonly durability: "memory" | "process" | "host" | "failover";
  /**
   * How long, in milliseconds, entries and their receipts outlive their archiving, and the
   * feed serves an entry after it is sequenced. Dedupe by writeId holds within it; it must
   * exceed the append deadline (strictly: at equality a reclaim and a last retry can share an
   * instant).
   */
  readonly retention: number;
  /** The chain formats the store holds, and the one new streams are created with. */
  readonly formats: { readonly reads: readonly number[]; readonly writes: number };
}

export interface Limits {
  readonly entryBytes: number;
  readonly batchEntries: number;
  readonly batchBytes: number;
  /** Retained payload bytes. */
  readonly streamBytes: number;
  /** Retained entries. */
  readonly streamEntries: number;
  readonly streamBytesSoft: number;
  readonly streamEntriesSoft: number;
}

/**
 * The contract's own levels, as data: what concerns 1, 3 and 4 define, for any store. A store
 * adds its own gauges by extending this; what to alert on is the operator's, not the ledger's.
 */
export interface StoreHealth {
  readonly epoch: ReadonlyMap<Partition, number>;
  readonly partitions: ReadonlyMap<
    Partition,
    {
      /** Committed rows not yet sequenced. */
      readonly pending: number;
      /** Age of the oldest pending row on the store clock; 0 when none. */
      readonly lagMs: number;
      /** Store clock when the sequencer last ran; for a store that sequences in `commit`, the last commit's stamp. */
      readonly sequencedAt: number;
    }
  >;
  /** Archive marks (one per `archivePrior`) past retention whose entries the next sweep reclaims. */
  readonly reclaimBacklog: number;
  /** Store clock when a reclaim sweep last completed; `null` before the first. */
  readonly sweptAt: number | null;
  readonly schema: string;
}

/** The engine's levels joined to the store's. */
export interface LedgerHealth extends StoreHealth {
  readonly inFlightBytes: number;
  readonly lanes: number;
  readonly deepestLane: number;
}

/**
 * Disposing a ledger refuses new calls with `LedgerUnavailable`, lets calls in flight
 * finish, ends every pending `wait`, and disposes its store.
 */
export interface Ledger<Trace = unknown> extends AsyncDisposable {
  readonly partitions: number;
  readonly guarantees: Guarantees;
  readonly limits: Limits;

  /**
   * One atomic append, decided in this order: `too-large` for an entry or batch over its
   * limit; `ok` with `replayed` if this writeId already landed in the stream; `sealed`;
   * `archived` if a fenced `expect.next` is below the low-water mark; `conflict` if the
   * fence fails; `too-large` if the stream would pass its limits (a terminal append, at most
   * one entry and the seal, always fits); then the write.
   *
   * Results are definite. A thrown `LedgerUnavailable` means this call wrote nothing. A
   * thrown `LedgerAmbiguous` means this call may have written and could not find out.
   * Either way, retrying the identical request within `guarantees.retention` is safe.
   */
  append(
    stream: StreamName,
    request: AppendRequest,
    options?: AppendOptions<Trace>,
  ): Promise<AppendResult>;

  /**
   * The head, or `null` for a stream never appended to; it reflects every append that has returned. With `writeId`, also whether an append
   * with that writeId landed and still has its receipt (concern 4): `landed` is its positions.
   */
  info(stream: StreamName): Promise<StreamInfo | null>;
  info(
    stream: StreamName,
    writeId: WriteId,
  ): Promise<(StreamInfo & { readonly landed: Landed | null }) | null>;

  /** Entries from `from`, at most `limit` (default 100), verified against their chain. */
  read(stream: StreamName, from: Seq, limit?: number): Promise<StreamPage>;

  /**
   * One page of a partition's feed after `cursor`; `null` reads from the oldest retained. Each
   * entry's `dataHash` is verified against its data.
   */
  readAll(partition: Partition, cursor: Cursor | null, query?: FeedQuery): Promise<FeedPage>;

  /** The cursor after everything sequenced so far: `readAll` from it returns only what lands later. */
  end(partition: Partition): Promise<Cursor>;

  /** The partition's streams in code-point order, after `after` (`null`: from the first). */
  readStreams(
    partition: Partition,
    after: StreamName | null,
    limit?: number,
  ): Promise<StreamListing>;

  /**
   * Resolves with the partitions that have sequenced entries past their cursor: at once if
   * any do, else when one does. Rejects with the signal's reason when it aborts, with
   * `LedgerCursorStale` when a cursor is past a failover's fork, and with
   * `LedgerUnavailable` when the ledger closes.
   */
  wait(cursors: ReadonlyMap<Partition, Cursor | null>, signal?: AbortSignal): Promise<Partition[]>;

  /**
   * Nulls the entry's `data` and, in the same step, appends a `REDACT` entry recording
   * `{ seq, dataHash }`, so projections learn of it through the feed and the stream carries
   * the audit. Allowed on a sealed stream; exempt from the stream limits. Idempotent forever:
   * a position already nulled is `already`, and nothing is written. A ledger's own entries
   * (`$`-typed) cannot be redacted. Redaction is not erasure: backups and projections still
   * hold the bytes.
   */
  redact(stream: StreamName, seq: Seq): Promise<RedactResult>;

  health(): Promise<LedgerHealth>;
}

const BRAND = Symbol.for("@agentick/ledger/error");

/** True for every error any copy of this package raises. */
export const isLedgerError = (error: unknown): error is LedgerError =>
  typeof error === "object" && error !== null && BRAND in error;

/** Where an error happened, as fields a log pipeline can group on; each is set where the engine knows it. */
export interface ErrorContext {
  readonly stream?: StreamName;
  readonly partition?: Partition;
  readonly writeId?: WriteId;
  readonly attempts?: number;
  readonly epoch?: number;
  readonly cause?: unknown;
}

/** Every error a ledger raises; `code` says which. */
export abstract class LedgerError extends Error {
  abstract readonly code: string;
  readonly [BRAND] = true;
  readonly stream?: StreamName;
  readonly partition?: Partition;
  readonly writeId?: WriteId;
  readonly attempts?: number;
  readonly epoch?: number;
  constructor(message: string, context: ErrorContext = {}) {
    super(message, context.cause === undefined ? undefined : { cause: context.cause });
    const { cause: _, ...fields } = context;
    Object.assign(this, fields);
  }
  override get name(): string {
    return this.constructor.name;
  }
}

/** This call may have written; the ledger could not find out. */
export class LedgerAmbiguous extends LedgerError {
  readonly code = "ambiguous";
}

/** This call wrote nothing. */
export class LedgerUnavailable extends LedgerError {
  readonly code = "unavailable";
}

/**
 * The partition lost history in a failover: the cursor points past what survived. Resume
 * from `resumeFrom`, the fork point; anything derived from entries after it may be gone.
 */
export class LedgerCursorStale extends LedgerError {
  readonly code = "cursor-stale";
  constructor(
    message: string,
    readonly resumeFrom: Cursor,
    context?: ErrorContext,
  ) {
    super(message, context);
  }
}

/** The store answered something the contract makes impossible. */
export class LedgerCorrupt extends LedgerError {
  readonly code = "corrupt";
}

/**
 * The store and this engine do not speak the same formats or schema: at `createLedger` for
 * the store's declarations, and on reading a stream whose format this engine does not read.
 */
export class LedgerIncompatible extends LedgerError {
  readonly code = "incompatible";
}

/** A caller bug. */
export class LedgerMisuse extends LedgerError {
  constructor(
    readonly code:
      | "invalid-stream"
      | "invalid-append"
      | "invalid-read"
      | "invalid-cursor"
      | "write-id-reused",
    message: string,
    context?: ErrorContext,
  ) {
    super(message, context);
  }
}
