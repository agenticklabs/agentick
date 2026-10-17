import { randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { FORMAT, genesis } from "./chain.js";
import {
  LedgerCorrupt,
  LedgerCursorStale,
  LedgerIncompatible,
  LedgerMisuse,
  LedgerUnavailable,
  type Cursor,
  type Entry,
  type FeedPage,
  type Guarantees,
  type Hash,
  type Head,
  type Limits,
  type Partition,
  type Seq,
  type StoreHealth,
  type StreamListing,
  type StreamName,
  type WriteId,
} from "./contract.js";
import { isHead } from "./head.js";
import { DEFAULT_LIMITS } from "./limits.js";
import { partitionOf } from "./partition.js";
import type {
  Durable,
  FeedRead,
  HeadId,
  LedgerStore,
  Loaded,
  Lossy,
  Receipt,
  StreamSlice,
  Write,
} from "./store.js";

export interface SqliteOptions {
  /** Default 256. Fixed when the file is created; another count on reopen is refused. */
  readonly partitions?: number;
  readonly limits?: Partial<Limits>;
  /** Milliseconds; default 30 days. */
  readonly retention?: number;
  /** The store clock; default `Date.now`. A given clock is trusted as it is: `health().clockSkewMs` is `null`. */
  readonly now?: () => number;
  /** For a new file only, without `:`; an existing file's id wins and a different one is refused. */
  readonly storeId?: string;
  /**
   * `FULL` (default) fsyncs every commit and declares `durability: "host"`. `NORMAL` may lose
   * the last commits on power loss and `OFF` may also corrupt the file; both declare `"process"`.
   */
  readonly synchronous?: "FULL" | "NORMAL" | "OFF";
  /** How often `wait` re-checks for commits from another process. Default 250 ms. */
  readonly pollMs?: number;
  /** The reclaim sweep and the generation check also run on this timer. Default 60 s; 0 is never. */
  readonly sweepIntervalMs?: number;
}

export interface SqliteHealth extends StoreHealth {
  /**
   * How far the store clock has run ahead of the monotonic clock's pace since open, which the
   * sweep ignores; `null` when the clock was given. Past an hour the pace re-anchors (a host
   * that slept), so this never exceeds it.
   */
  readonly clockSkewMs: number | null;
  /** How far the newest stamp in the file is ahead of the store clock: stamps an earlier handle wrote under a clock that had jumped, which the sweep waits out. */
  readonly stampsAheadMs: number;
}

export interface SqliteStore extends LedgerStore, Lossy {
  readonly path: string;
  fence(partition: Partition): Promise<number>;
  /** Run the reclaim and trim sweep now: what it reclaimed and trimmed. */
  sweep(): { reclaimedAppends: number; trimmedRows: number };
  /** Promote the checkpoint, or an earlier copy of this store's file (`VACUUM INTO`, or copied while closed). */
  failover(replica?: string): void;
  health(): Promise<SqliteHealth>;
}

/** A file-backed store: its data outlives the handle. */
export interface SqliteFileStore extends SqliteStore, Durable {
  reopen(): Promise<SqliteFileStore>;
}

export const MEMORY = ":memory:";

/**
 * A ledger store in one SQLite file, or in memory under `":memory:"`. One writer at a time, so
 * `commit` is a single `BEGIN IMMEDIATE` transaction that checks the head, writes, and assigns
 * the feed's positions itself: no sequencer, no pending rows. The file's lineage is a
 * generation, kept in the file and beside it: a file opened without its generation was restored
 * or copied, which is a lossy failover, so every partition's epoch moves on and forks at its
 * feed's end. Cursors name the generation they were issued in, so one from a lineage the store
 * does not know is stale, never taken at face value. Needs Node 22.13 or later for `node:sqlite`.
 */
export function sqlite(path: typeof MEMORY, options?: SqliteOptions): SqliteStore;
export function sqlite(path: string, options?: SqliteOptions): SqliteFileStore;
export function sqlite(path: string, options: SqliteOptions = {}): SqliteStore {
  return path === MEMORY ? new Store(path, options) : new FileStore(path, options);
}

const SCHEMA = "sqlite/1";
const CURSOR_VERSION = 1;
/** Layouts once issued and no longer parsed: a cursor in one is stale, not misuse. */
const RETIRED_CURSOR_VERSIONS: ReadonlySet<number> = new Set();
const CURSOR = /^(0|[1-9]\d*):([^:]+):(0|[1-9]\d*):([^:]+):(0|[1-9]\d*):(0|[1-9]\d*)$/;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** `readPartition` scans at least this many positions, so a filtered reader makes progress. */
const SCAN_FLOOR = 1000;
/** Short: a commit blocked by another process returns `LedgerUnavailable` and the engine backs off without holding the event loop. */
const BUSY_TIMEOUT_MS = 100;
const JOURNAL_SIZE_LIMIT = 64 * 1024 * 1024;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS generations (ordinal INTEGER PRIMARY KEY, generation TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS partitions (
  partition INTEGER PRIMARY KEY, epoch INTEGER NOT NULL,
  feed_next INTEGER NOT NULL, feed_low INTEGER NOT NULL, last_stored_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS forks (
  partition INTEGER NOT NULL, generation TEXT NOT NULL, epoch INTEGER NOT NULL,
  position INTEGER NOT NULL, PRIMARY KEY (partition, generation, epoch));
CREATE TABLE IF NOT EXISTS streams (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, partition INTEGER NOT NULL,
  format INTEGER NOT NULL, next INTEGER NOT NULL, last_hash BLOB NOT NULL,
  low_water INTEGER NOT NULL, anchor BLOB NOT NULL, sealed INTEGER NOT NULL, bytes INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS streams_by_partition ON streams (partition, name);
CREATE TABLE IF NOT EXISTS entries (
  stream_id INTEGER NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, data BLOB, meta BLOB,
  data_hash BLOB NOT NULL, hash BLOB NOT NULL, snapshot INTEGER NOT NULL, write_id TEXT NOT NULL,
  stored_at REAL NOT NULL, PRIMARY KEY (stream_id, seq));
CREATE TABLE IF NOT EXISTS appends (
  stream_id INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, write_id TEXT NOT NULL,
  prev_hash BLOB NOT NULL, last_hash BLOB NOT NULL, digest BLOB NOT NULL, format INTEGER NOT NULL,
  PRIMARY KEY (stream_id, first), UNIQUE (stream_id, write_id));
CREATE TABLE IF NOT EXISTS archives (
  stream_id INTEGER NOT NULL, low_water INTEGER NOT NULL, archived_at REAL NOT NULL,
  PRIMARY KEY (stream_id, low_water));
CREATE INDEX IF NOT EXISTS archives_by_time ON archives (archived_at);
CREATE TABLE IF NOT EXISTS feed (
  partition INTEGER NOT NULL, position INTEGER NOT NULL, stream_id INTEGER NOT NULL,
  seq INTEGER NOT NULL, stored_at REAL NOT NULL, PRIMARY KEY (partition, position));
`;

/** Every table a replica copy carries; `meta` keeps the identity across a failover. */
const DATA_TABLES = [
  "generations",
  "partitions",
  "forks",
  "streams",
  "entries",
  "appends",
  "archives",
  "feed",
];

const ENTRY_COLUMNS = `s.name, s.format, e.seq, e.type, e.data, e.meta, e.data_hash, e.hash,
  e.snapshot, e.write_id, e.stored_at`;

interface StreamRow {
  readonly id: number;
  readonly name: string;
  readonly partition: number;
  readonly format: number;
  readonly next: number;
  readonly last_hash: Uint8Array;
  readonly low_water: number;
  readonly anchor: Uint8Array;
  readonly sealed: number;
  readonly bytes: number;
}

interface EntryRow {
  readonly name: string;
  readonly format: number;
  readonly seq: number;
  readonly type: string;
  readonly data: Uint8Array | null;
  readonly meta: Uint8Array | null;
  readonly data_hash: Uint8Array;
  readonly hash: Uint8Array;
  readonly snapshot: number;
  readonly write_id: string;
  readonly stored_at: number;
}

interface ReceiptRow {
  readonly write_id: string;
  readonly first: number;
  readonly last: number;
  readonly prev_hash: Uint8Array;
  readonly last_hash: Uint8Array;
  readonly digest: Uint8Array;
  readonly format: number;
}

interface PartitionRow {
  readonly partition: number;
  readonly epoch: number;
  readonly feed_next: number;
  readonly feed_low: number;
  readonly last_stored_at: number;
}

interface GenerationRow {
  readonly ordinal: number;
  readonly generation: string;
}

interface ForkRow {
  readonly partition: number;
  readonly generation: string;
  readonly epoch: number;
  readonly position: number;
}

interface Waiter {
  readonly check: () => void;
  readonly finish: () => void;
}

class Store implements SqliteStore {
  readonly backend = "sqlite";
  readonly partitions: number;
  readonly guarantees: Guarantees;
  readonly limits: Limits;
  readonly path: string;

  protected readonly options: SqliteOptions;
  protected readonly generationPath: string | null;
  protected readonly db: DatabaseSync;
  protected readonly sql: Statements;
  private readonly now: () => number;
  /** The store clock, held to the monotonic clock's pace: what stamps and the sweep measure on. */
  private readonly trusted: () => number;
  private readonly retention: number;
  private readonly pollMs: number;
  private readonly waiters = new Set<Waiter>();
  private readonly timer: NodeJS.Timeout | null;
  private replicaPath: string | null = null;
  private closed = false;
  private nextSweepDue = Number.POSITIVE_INFINITY;
  private generationBroken: string | null = null;

  constructor(path: string, options: SqliteOptions) {
    this.path = path;
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.trusted = options.now ?? pacedBy(() => performance.now(), this.now, HOUR);
    this.retention = options.retention ?? 30 * DAY;
    this.pollMs = options.pollMs ?? 250;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    const inMemory = path === MEMORY;
    this.generationPath = inMemory ? null : `${path}.generation`;
    const synchronous = options.synchronous ?? "FULL";

    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      if (!inMemory) {
        const { journal_mode } = this.db.prepare("PRAGMA journal_mode = WAL").get() as {
          journal_mode: string;
        };
        if (journal_mode !== "wal") {
          throw new LedgerUnavailable(
            `${path} cannot use WAL mode (journal_mode is ${journal_mode})`,
          );
        }
        this.db.exec(`PRAGMA synchronous = ${synchronous}`);
        this.db.exec("PRAGMA fullfsync = ON");
        this.db.exec("PRAGMA checkpoint_fullfsync = ON");
        this.db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);
      }
      this.db.exec("PRAGMA secure_delete = FAST");
      this.db.exec(SCHEMA_SQL);
      this.sql = prepare(this.db);

      const { storeId, partitions } = this.openMeta(options.partitions ?? 256, options.storeId);
      this.partitions = partitions;
      this.guarantees = {
        storeId,
        durability: inMemory ? "memory" : synchronous === "FULL" ? "host" : "process",
        retention: this.retention,
        formats: { reads: [FORMAT], writes: FORMAT },
      };
      this.checkGeneration("open");
      this.scheduleSweep();
    } catch (error) {
      this.db.close();
      throw error;
    }

    const every = options.sweepIntervalMs ?? 60_000;
    this.timer = every > 0 ? setInterval(() => this.tick(), every) : null;
    this.timer?.unref();
  }

  // --- open -----------------------------------------------------------------------------------

  /** Inside one write transaction, since two processes may open one new file together. */
  private openMeta(
    wantedPartitions: number,
    wantedId: string | undefined,
  ): { storeId: string; partitions: number } {
    if (!Number.isSafeInteger(wantedPartitions) || wantedPartitions < 1) {
      throw new RangeError("partitions is a positive safe integer");
    }
    if (wantedId !== undefined && !/^[^:\s]+$/.test(wantedId)) {
      throw new RangeError("storeId has no colon and no whitespace");
    }
    return this.transaction(() => {
      const meta = new Map(
        this.sql.metaAll.all<{ key: string; value: string }>().map((r) => [r.key, r.value]),
      );
      if (!meta.has("store_id")) {
        const storeId = wantedId ?? randomUUID();
        this.sql.metaSet.run("store_id", storeId);
        this.sql.metaSet.run("schema", SCHEMA);
        this.sql.metaSet.run("partitions", String(wantedPartitions));
        this.sql.metaSet.run("format_writes", String(FORMAT));
        for (let p = 0; p < wantedPartitions; p++) this.sql.partitionInit.run(p, 0, 0, 0, 0);
        this.beginGeneration("created");
        return { storeId, partitions: wantedPartitions };
      }
      const schema = meta.get("schema");
      if (schema !== SCHEMA)
        throw new LedgerIncompatible(`store schema ${schema} is not ${SCHEMA}`);
      const partitions = Number(meta.get("partitions"));
      if (partitions !== wantedPartitions) {
        throw new LedgerIncompatible(`store has ${partitions} partitions, not ${wantedPartitions}`);
      }
      const storeId = meta.get("store_id")!;
      if (wantedId !== undefined && wantedId !== storeId) {
        throw new LedgerIncompatible(`store id is ${storeId}, not ${wantedId}`);
      }
      return { storeId, partitions };
    });
  }

  /**
   * At open, a generation beside the file that is missing or differs means the file was
   * restored or copied: a lossy failover. While open, it means the file changed under us:
   * refuse to serve.
   */
  protected checkGeneration(when: "open" | "timer"): void {
    if (this.generationPath === null) return;
    const beside = readGeneration(this.generationPath);
    if (beside === this.generation()) return;
    if (when === "timer") {
      this.generationBroken = `the generation beside ${this.path} is ${beside ?? "missing"}`;
      return;
    }
    this.moveEpochsOn("generation");
  }

  /** Every partition's epoch moves on and forks at its feed's end, under a new generation. */
  protected moveEpochsOn(reason: string): void {
    this.transaction(() => {
      const current = this.generation();
      if (this.generationPath !== null && readGeneration(this.generationPath) === current) return;
      for (const row of this.sql.partitionsAll.all<PartitionRow>()) {
        this.sql.forkInsert.run(row.partition, current, row.epoch, row.feed_next);
        this.sql.partitionSetEpoch.run(row.epoch + 1, row.partition);
      }
      this.beginGeneration(reason);
    });
    this.generationBroken = null;
  }

  /** Inside a write transaction; the file beside is written before `COMMIT`, so a failure rolls back. */
  private beginGeneration(reason: string): void {
    const generation = randomBytes(8).toString("hex");
    const last = this.sql.generationLast.get<{ ordinal: number }>()?.ordinal ?? 0;
    this.sql.generationInsert.run(last + 1, generation);
    this.sql.metaSet.run("generation", generation);
    this.sql.metaSet.run("last_fork_reason", reason);
    if (this.generationPath !== null) writeAtomically(this.generationPath, generation);
  }

  private generation(): string {
    const generation = this.meta("generation");
    if (generation === null) throw new LedgerCorrupt(`${this.path} has no generation`);
    return generation;
  }

  // --- the seam -------------------------------------------------------------------------------

  async load(stream: StreamName, writeId?: WriteId): Promise<Loaded> {
    this.ready();
    this.sweepIfDue();
    return this.readTransaction(() => {
      const row = this.streamRow(stream);
      const receipt =
        row && writeId !== undefined
          ? toReceipt(this.sql.receiptByWriteId.get<ReceiptRow>(row.id, writeId))
          : null;
      return { epoch: this.epochOf(stream, row), head: row ? toHead(row) : null, receipt };
    });
  }

  async commit(stream: StreamName, ifHead: HeadId, write: Write): Promise<boolean> {
    this.ready();
    this.sweepIfDue();
    this.begin("BEGIN IMMEDIATE");
    try {
      if (!this.applyWrite(stream, ifHead, write)) {
        this.db.exec("ROLLBACK");
        return false;
      }
    } catch (error) {
      this.rollbackQuietly();
      throw new LedgerUnavailable("commit rolled back", { stream, cause: error });
    }
    this.db.exec("COMMIT"); // a throw here is "may have written" and propagates as it is
    this.wake();
    return true;
  }

  private applyWrite(stream: StreamName, ifHead: HeadId, write: Write): boolean {
    const row = this.streamRow(stream);
    const partition = this.partition(row?.partition ?? write.partition);
    if (partition.epoch !== ifHead.epoch || !isHead(row ? toHead(row) : null, ifHead)) {
      return false;
    }
    const { head } = write;
    const storedAt = Math.max(this.trusted(), partition.last_stored_at);
    const id =
      row === null
        ? Number(
            this.sql.streamInsert.run(
              stream,
              partition.partition,
              head.format,
              head.next,
              head.lastHash,
              head.lowWater,
              head.anchor,
              head.sealed ? 1 : 0,
              head.bytes,
            ).lastInsertRowid,
          )
        : row.id;
    if (row !== null) {
      this.sql.streamUpdate.run(
        head.next,
        head.lastHash,
        head.lowWater,
        head.anchor,
        head.sealed ? 1 : 0,
        head.bytes,
        id,
      );
    }
    let position = partition.feed_next;
    for (const entry of write.entries) {
      this.sql.entryInsert.run(
        id,
        entry.seq,
        entry.type,
        entry.data,
        entry.meta,
        entry.dataHash,
        entry.hash,
        entry.snapshot ? 1 : 0,
        entry.writeId,
        storedAt,
      );
      this.sql.feedInsert.run(partition.partition, position++, id, entry.seq, storedAt);
    }
    const { receipt } = write;
    this.sql.receiptInsert.run(
      id,
      receipt.first,
      receipt.last,
      receipt.writeId,
      receipt.prevHash,
      receipt.lastHash,
      receipt.digest,
      receipt.format,
    );
    if (head.lowWater > (row?.low_water ?? 0)) {
      this.sql.archiveInsert.run(id, head.lowWater, storedAt);
      this.nextSweepDue = Math.min(this.nextSweepDue, storedAt + this.retention);
    }
    if (write.redact !== undefined) this.sql.entryRedact.run(id, write.redact);
    if (write.entries.length > 0 && partition.feed_next === partition.feed_low) {
      this.nextSweepDue = Math.min(this.nextSweepDue, storedAt + this.retention);
    }
    this.sql.partitionAdvance.run(position, storedAt, partition.partition);
    return true;
  }

  async readStream(stream: StreamName, from: Seq, limit: number): Promise<StreamSlice> {
    this.ready();
    this.sweepIfDue();
    return this.readTransaction(() => {
      const row = this.streamRow(stream);
      const epoch = this.epochOf(stream, row);
      if (row === null) return { epoch, head: null, prevHash: genesis(), entries: [] };
      const entries = this.sql.entriesFrom.all<EntryRow>(row.id, from, from + limit).map(toEntry);
      return { epoch, head: toHead(row), prevHash: this.prevHash(row, from), entries };
    });
  }

  private prevHash(row: StreamRow, from: Seq): Hash {
    if (from <= 0) return genesis();
    if (from <= row.low_water) return row.anchor;
    if (from >= row.next) return row.last_hash;
    const before = this.sql.entryHash.get<{ hash: Uint8Array }>(row.id, from - 1);
    if (!before) throw new LedgerCorrupt(`entry ${from - 1} of ${row.name} is missing`);
    return before.hash;
  }

  async readPartition(
    partition: Partition,
    cursor: Cursor | null,
    read: FeedRead,
  ): Promise<FeedPage> {
    this.ready();
    this.sweepIfDue();
    return this.readTransaction(() => {
      const state = this.partition(partition);
      const generation = this.generation();
      const at = this.positionOf(state, generation, cursor);
      if (at < state.feed_low) {
        return { kind: "trimmed", from: this.cursor(state, generation, state.feed_low) };
      }
      const limit = Math.max(1, read.limit);
      const scanEnd = Math.min(state.feed_next, at + Math.max(limit, SCAN_FLOOR));
      const rows =
        read.prefix === undefined || read.prefix === ""
          ? this.sql.feedPage.all<EntryRow & { position: number }>(partition, at, scanEnd, limit)
          : this.sql.feedPagePrefixed.all<EntryRow & { position: number }>(
              partition,
              at,
              scanEnd,
              read.prefix,
              limit,
            );
      const next = rows.length >= limit ? rows[rows.length - 1]!.position + 1 : scanEnd;
      return {
        kind: "entries",
        entries: rows.map(toEntry),
        next: this.cursor(state, generation, next),
        caughtUp: next >= state.feed_next,
        lagMs: 0,
      };
    });
  }

  async readStreams(
    partition: Partition,
    after: StreamName | null,
    limit: number,
  ): Promise<StreamListing> {
    this.ready();
    this.sweepIfDue();
    this.partition(partition);
    const rows = this.sql.streamNames.all<{ name: string }>(partition, after ?? "", limit + 1);
    return { names: rows.slice(0, limit).map((row) => row.name), atEnd: rows.length <= limit };
  }

  async behind(cursors: ReadonlyMap<Partition, Cursor | null>): Promise<Partition[]> {
    this.ready();
    this.sweepIfDue();
    return this.readTransaction(() => this.partitionsBehind(cursors));
  }

  private partitionsBehind(cursors: ReadonlyMap<Partition, Cursor | null>): Partition[] {
    const generation = this.generation();
    const behind: Partition[] = [];
    for (const [partition, cursor] of cursors) {
      const state = this.partition(partition);
      if (this.positionOf(state, generation, cursor) < state.feed_next) behind.push(partition);
    }
    return behind;
  }

  async end(partition: Partition): Promise<Cursor> {
    this.ready();
    this.sweepIfDue();
    return this.readTransaction(() => {
      const state = this.partition(partition);
      return this.cursor(state, this.generation(), state.feed_next);
    });
  }

  // Arm, then check; another process's commit raises no event here, so the poll stands in for it.
  wait(cursors: ReadonlyMap<Partition, Cursor | null>, signal: AbortSignal): Promise<void> {
    this.ready();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        this.waiters.delete(waiter);
        signal.removeEventListener("abort", finish);
        clearInterval(poll);
        outcome();
      };
      const finish = () => settle(resolve);
      const check = () => {
        if (settled) return;
        try {
          this.ready();
          if (this.readTransaction(() => this.partitionsBehind(cursors)).length > 0) finish();
        } catch (error) {
          settle(() => reject(error as Error));
        }
      };
      const waiter: Waiter = { check, finish };
      this.waiters.add(waiter);
      signal.addEventListener("abort", finish, { once: true });
      const poll = setInterval(check, this.pollMs);
      poll.unref();
      if (signal.aborted) return finish();
      check();
    });
  }

  async fence(partition: Partition): Promise<number> {
    this.ready();
    return this.transaction(() => {
      const row = this.partition(partition);
      this.sql.forkInsert.run(partition, this.generation(), row.epoch, row.feed_next);
      this.sql.partitionSetEpoch.run(row.epoch + 1, partition);
      return row.epoch + 1;
    });
  }

  async health(): Promise<SqliteHealth> {
    this.ready();
    const epoch = new Map<Partition, number>();
    const partitions = new Map<
      Partition,
      { pending: number; lagMs: number; sequencedAt: number }
    >();
    for (const row of this.sql.partitionsAll.all<PartitionRow>()) {
      epoch.set(row.partition, row.epoch);
      partitions.set(row.partition, { pending: 0, lagMs: 0, sequencedAt: row.last_stored_at });
    }
    const backlog = this.sql.reclaimBacklog.get<{ n: number }>(this.horizon())!;
    const swept = this.meta("swept_at");
    return {
      epoch,
      partitions,
      reclaimBacklog: backlog.n,
      sweptAt: swept === null ? null : Number(swept),
      schema: SCHEMA,
      clockSkewMs: this.options.now ? null : Math.max(0, this.now() - this.trusted()),
      stampsAheadMs: Math.max(0, this.sql.newestStamp.get<{ at: number }>()!.at - this.trusted()),
    };
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    for (const waiter of [...this.waiters]) waiter.finish();
    this.db.close();
    if (this.replicaPath !== null) rmSync(this.replicaPath, { force: true });
  }

  // --- lossy failover, for tests --------------------------------------------------------------

  checkpoint(): void {
    this.ready();
    this.replicaPath ??= join(tmpdir(), `ledger-replica-${randomUUID()}.db`);
    rmSync(this.replicaPath, { force: true });
    this.db.exec(`VACUUM INTO ${quote(this.replicaPath)}`);
  }

  /**
   * Promote the replica, or an empty store without one. The replica's generations are a
   * prefix of the live ones; each live generation above them diverges from the replica at
   * the lowest position where its ancestry left the replica's (its own forks come along), and
   * the replica's own generation forks at the restored feed's end. Cursors from any of them
   * then resume at the right place, and a lineage this store never saw is stale from the start.
   */
  failover(replica = this.replicaPath ?? undefined): void {
    this.ready();
    const attached = replica !== undefined;
    if (attached) this.db.exec(`ATTACH ${quote(replica)} AS replica`);
    try {
      this.transaction(() => {
        if (attached) this.assertReplicaIsOurs();
        const live = {
          generations: this.sql.generationsAll.all<GenerationRow>(),
          forks: this.sql.forksAll.all<ForkRow>(),
          epoch: new Map(
            this.sql.partitionsAll.all<PartitionRow>().map((r) => [r.partition, r.epoch]),
          ),
        };
        for (const table of DATA_TABLES) {
          this.db.exec(`DELETE FROM ${table}`);
          if (attached) this.db.exec(`INSERT INTO ${table} SELECT * FROM replica.${table}`);
        }
        if (!attached) {
          for (let p = 0; p < this.partitions; p++) this.sql.partitionInit.run(p, 0, 0, 0, 0);
        }
        const restored = this.sql.generationsAll.all<GenerationRow>();
        const above = lineageAbove(live.generations, restored);
        const restoredGeneration = restored.at(-1)?.generation ?? null;
        const liveGeneration = live.generations.at(-1)!.generation;
        for (const row of this.sql.partitionsAll.all<PartitionRow>()) {
          const p = row.partition;
          const forks = live.forks.filter((f) => f.partition === p);
          let divergence = row.feed_next;
          if (restoredGeneration !== null) {
            this.sql.forkInsert.run(p, restoredGeneration, row.epoch, divergence);
          }
          let parent = restoredGeneration;
          for (const { generation } of above) {
            divergence = Math.min(divergence, parent === null ? 0 : endOf(forks, parent).position);
            const own = forks.filter((f) => f.generation === generation);
            for (const f of own) this.sql.forkInsert.run(p, generation, f.epoch, f.position);
            const lastEpoch =
              generation === liveGeneration ? live.epoch.get(p)! : endOf(own, generation).epoch;
            this.sql.forkInsert.run(p, generation, lastEpoch, divergence);
            parent = generation;
          }
          this.sql.partitionSetEpoch.run(Math.max(row.epoch, live.epoch.get(p)!) + 1, p);
        }
        for (const { ordinal, generation } of above) {
          this.sql.generationInsert.run(ordinal, generation);
        }
        this.beginGeneration("failover");
      });
    } finally {
      if (attached) this.db.exec("DETACH replica");
    }
    this.scheduleSweep();
    this.wake();
  }

  private assertReplicaIsOurs(): void {
    const id = this.db.prepare("SELECT value FROM replica.meta WHERE key = 'store_id'").get() as
      | { value: string }
      | undefined;
    if (id?.value !== this.guarantees.storeId) {
      throw new LedgerIncompatible(
        `the replica is of store ${id?.value ?? "(none)"}, not ${this.guarantees.storeId}`,
      );
    }
  }

  // --- the sweep: reclaim archived appends and trim the feed, monotone in position ------------

  sweep(): { reclaimedAppends: number; trimmedRows: number } {
    this.ready();
    if (!Number.isFinite(this.retention)) return { reclaimedAppends: 0, trimmedRows: 0 };
    const horizon = this.horizon();
    return this.transaction(() => {
      let trimmedRows = 0;
      for (const row of this.sql.partitionsAll.all<PartitionRow>()) {
        const kept = this.sql.feedFirstRetained.get<{ position: number }>(row.partition, horizon);
        const cut = kept?.position ?? row.feed_next;
        if (cut <= row.feed_low) continue;
        trimmedRows += Number(this.sql.feedTrim.run(row.partition, cut).changes);
        this.sql.partitionSetFeedLow.run(cut, row.partition);
      }
      let reclaimedAppends = 0;
      for (const { stream_id, low_water } of this.sql.archivesDue.all<{
        stream_id: number;
        low_water: number;
      }>(horizon)) {
        reclaimedAppends += Number(this.sql.receiptsReclaim.run(stream_id, low_water).changes);
        this.sql.entriesReclaim.run(stream_id, low_water);
        this.sql.archivesConsume.run(stream_id, low_water);
      }
      this.sql.metaSet.run("swept_at", String(this.trusted()));
      this.scheduleSweep();
      return { reclaimedAppends, trimmedRows };
    });
  }

  private scheduleSweep(): void {
    if (!Number.isFinite(this.retention)) {
      this.nextSweepDue = Number.POSITIVE_INFINITY;
      return;
    }
    const oldest =
      this.sql.archivesOldest.get<{ at: number | null }>()!.at ?? Number.POSITIVE_INFINITY;
    const feeds = this.sql.feedOldestPerPartition.all<{ at: number }>().map((row) => row.at);
    this.nextSweepDue = Math.min(oldest, ...feeds) + this.retention;
  }

  private sweepIfDue(): void {
    if (this.trusted() < this.nextSweepDue) return;
    try {
      this.sweep();
    } catch (error) {
      throw new LedgerUnavailable("the reclaim sweep failed", { cause: error });
    }
  }

  private tick(): void {
    if (this.closed) return;
    try {
      this.checkGeneration("timer");
      if (this.generationBroken === null) this.sweep();
    } catch {
      // the next call runs the same sweep and surfaces the error
    }
  }

  private horizon(): number {
    return Number.isFinite(this.retention)
      ? this.trusted() - this.retention
      : Number.NEGATIVE_INFINITY;
  }

  // --- cursors --------------------------------------------------------------------------------

  private cursor(state: PartitionRow, generation: string, position: number): Cursor {
    const { storeId } = this.guarantees;
    return `${CURSOR_VERSION}:${storeId}:${state.partition}:${generation}:${state.epoch}:${position}` as Cursor;
  }

  /** The position a cursor names in `state`'s partition; `null` is the oldest retained. */
  private positionOf(state: PartitionRow, generation: string, cursor: Cursor | null): number {
    if (cursor === null) return state.feed_low;
    const { partition } = state;
    const invalid = (why: string) =>
      new LedgerMisuse("invalid-cursor", `${cursor}: ${why}`, { partition });
    const stale = (from: number, why: string) =>
      new LedgerCursorStale(`${cursor}: ${why}`, this.cursor(state, generation, from), {
        partition,
        epoch: state.epoch,
      });
    const parts = CURSOR.exec(cursor);
    if (!parts) throw invalid("not a cursor of this store");
    const [, version, storeId, cursorPartition, lineage, epochText, positionText] = parts;
    if (Number(version) !== CURSOR_VERSION) {
      if (RETIRED_CURSOR_VERSIONS.has(Number(version))) {
        throw stale(state.feed_low, "a cursor of an older layout");
      }
      throw invalid("a layout this store never issued");
    }
    if (storeId !== this.guarantees.storeId) throw invalid("a cursor of another store");
    if (Number(cursorPartition) !== partition) throw invalid("a cursor of another partition");
    const epoch = Number(epochText);
    const position = Number(positionText);
    if (!Number.isSafeInteger(position) || !Number.isSafeInteger(epoch)) {
      throw invalid("not a position");
    }
    if (lineage !== generation) {
      const fork =
        this.sql.forkMin.get<{ position: number | null }>(partition, lineage, epoch)!.position ??
        this.sql.forkLast.get<{ position: number }>(partition, lineage)?.position ??
        null;
      if (fork === null) throw stale(state.feed_low, "a lineage this store does not know");
      if (position > fork) throw stale(fork, `positions from ${fork} were lost in a failover`);
      return position;
    }
    if (epoch > state.epoch) throw stale(state.feed_low, "an epoch this partition has not reached");
    if (epoch < state.epoch) {
      const fork = this.sql.forkMin.get<{ position: number | null }>(
        partition,
        generation,
        epoch,
      )!.position;
      if (fork === null) {
        throw new LedgerCorrupt(
          `partition ${partition} has no fork recorded since epoch ${epoch}`,
          { partition, epoch },
        );
      }
      if (position > fork) throw stale(fork, `positions from ${fork} were lost in a failover`);
    }
    if (position > state.feed_next) throw invalid("past the feed's end");
    return position;
  }

  // --- helpers --------------------------------------------------------------------------------

  protected ready(): void {
    if (this.closed) throw new LedgerUnavailable("the sqlite store is closed");
    if (this.generationBroken !== null) {
      throw new LedgerCorrupt(`epoch behind generation: ${this.generationBroken}`);
    }
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter.check();
  }

  private streamRow(name: StreamName): StreamRow | null {
    return this.sql.streamByName.get<StreamRow>(name) ?? null;
  }

  private epochOf(name: StreamName, row: StreamRow | null): number {
    return this.partition(row?.partition ?? partitionOf(name, this.partitions)).epoch;
  }

  protected partition(partition: Partition): PartitionRow {
    const row = this.sql.partitionGet.get<PartitionRow>(partition);
    if (!row) {
      throw new LedgerMisuse("invalid-cursor", `partition ${partition} does not exist`, {
        partition,
      });
    }
    return row;
  }

  protected meta(key: string): string | null {
    return this.sql.metaGet.get<{ value: string }>(key)?.value ?? null;
  }

  private begin(statement: "BEGIN" | "BEGIN IMMEDIATE"): void {
    try {
      this.db.exec(statement);
    } catch (error) {
      throw new LedgerUnavailable("could not begin a transaction", { cause: error });
    }
  }

  private rollbackQuietly(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // the transaction is already gone
    }
  }

  protected transaction<T>(body: () => T): T {
    this.begin("BEGIN IMMEDIATE");
    try {
      const result = body();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
  }

  /** Several statements as one read: another process's commit cannot land between them. */
  private readTransaction<T>(body: () => T): T {
    this.begin("BEGIN");
    try {
      const result = body();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.rollbackQuietly();
      if (error instanceof Error && "errcode" in error) {
        throw new LedgerUnavailable("read failed", { cause: error });
      }
      throw error;
    }
  }
}

class FileStore extends Store implements SqliteFileStore {
  async reopen(): Promise<SqliteFileStore> {
    this.ready();
    return new FileStore(this.path, this.options);
  }

  /** What a restore that copied the file without its generation does. */
  async loseGeneration(): Promise<void> {
    this.ready();
    rmSync(this.generationPath!, { force: true });
    this.checkGeneration("open");
  }
}

/** The live generations above the restored ones, which must be a prefix of them. */
function lineageAbove(
  live: readonly GenerationRow[],
  restored: readonly GenerationRow[],
): GenerationRow[] {
  const prefix = restored.every((row, i) => live[i]?.generation === row.generation);
  if (!prefix) throw new LedgerIncompatible("the replica is of another lineage of this store");
  return live.slice(restored.length);
}

/** A generation's last fork row: where it ended, at the epoch it ended in. */
function endOf(forks: readonly ForkRow[], generation: string): ForkRow {
  const own = forks.filter((f) => f.generation === generation);
  const last = own.reduce<ForkRow | null>(
    (a, b) => (a === null || b.epoch > a.epoch ? b : a),
    null,
  );
  if (last === null) throw new LedgerCorrupt(`generation ${generation} recorded no fork`);
  return last;
}

/**
 * `clock`, held to `monotonic`'s pace from here on. Ahead by more than `maxHold` it is taken
 * for a host that slept with its monotonic clock halted, and the pace re-anchors.
 */
function pacedBy(monotonic: () => number, clock: () => number, maxHold: number): () => number {
  let wall = clock();
  let mono = monotonic();
  return () => {
    const now = clock();
    const paced = wall + (monotonic() - mono);
    if (now - paced > maxHold) {
      wall = now;
      mono = monotonic();
      return now;
    }
    return Math.min(now, paced);
  };
}

const readGeneration = (path: string): string | null =>
  existsSync(path) ? readFileSync(path, "utf8").trim() : null;

function writeAtomically(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

const quote = (path: string): string => `'${path.replaceAll("'", "''")}'`;

type Params = readonly (null | number | string | Uint8Array)[];

interface Typed {
  get<T>(...params: Params): T | undefined;
  all<T>(...params: Params): T[];
  run(...params: Params): { changes: number | bigint; lastInsertRowid: number | bigint };
}

const typed = (statement: StatementSync): Typed => ({
  get: <T>(...params: Params) => statement.get(...params) as T | undefined,
  all: <T>(...params: Params) => statement.all(...params) as T[],
  run: (...params: Params) => statement.run(...params),
});

type Statements = ReturnType<typeof prepare>;

function prepare(db: DatabaseSync) {
  const p = (sql: string): Typed => typed(db.prepare(sql));
  return {
    metaAll: p("SELECT key, value FROM meta"),
    metaGet: p("SELECT value FROM meta WHERE key = ?"),
    metaSet: p(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ),
    generationsAll: p("SELECT ordinal, generation FROM generations ORDER BY ordinal"),
    generationLast: p("SELECT max(ordinal) AS ordinal FROM generations"),
    generationInsert: p("INSERT INTO generations (ordinal, generation) VALUES (?, ?)"),
    partitionInit: p(
      "INSERT INTO partitions (partition, epoch, feed_next, feed_low, last_stored_at) VALUES (?, ?, ?, ?, ?)",
    ),
    partitionGet: p(
      "SELECT partition, epoch, feed_next, feed_low, last_stored_at FROM partitions WHERE partition = ?",
    ),
    partitionsAll: p(
      "SELECT partition, epoch, feed_next, feed_low, last_stored_at FROM partitions ORDER BY partition",
    ),
    partitionSetEpoch: p("UPDATE partitions SET epoch = ? WHERE partition = ?"),
    partitionAdvance: p(
      "UPDATE partitions SET feed_next = ?, last_stored_at = ? WHERE partition = ?",
    ),
    partitionSetFeedLow: p("UPDATE partitions SET feed_low = ? WHERE partition = ?"),
    newestStamp: p("SELECT max(last_stored_at) AS at FROM partitions"),
    forksAll: p("SELECT partition, generation, epoch, position FROM forks"),
    forkInsert: p(
      `INSERT INTO forks (partition, generation, epoch, position) VALUES (?, ?, ?, ?)
       ON CONFLICT (partition, generation, epoch) DO UPDATE SET position = min(position, excluded.position)`,
    ),
    forkMin: p(
      "SELECT min(position) AS position FROM forks WHERE partition = ? AND generation = ? AND epoch >= ?",
    ),
    forkLast: p(
      "SELECT position FROM forks WHERE partition = ? AND generation = ? ORDER BY epoch DESC LIMIT 1",
    ),
    streamByName: p(
      "SELECT id, name, partition, format, next, last_hash, low_water, anchor, sealed, bytes FROM streams WHERE name = ?",
    ),
    streamInsert: p(
      "INSERT INTO streams (name, partition, format, next, last_hash, low_water, anchor, sealed, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    streamUpdate: p(
      "UPDATE streams SET next = ?, last_hash = ?, low_water = ?, anchor = ?, sealed = ?, bytes = ? WHERE id = ?",
    ),
    streamNames: p(
      "SELECT name FROM streams WHERE partition = ? AND name > ? ORDER BY name LIMIT ?",
    ),
    entryInsert: p(
      "INSERT INTO entries (stream_id, seq, type, data, meta, data_hash, hash, snapshot, write_id, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    entryRedact: p("UPDATE entries SET data = NULL WHERE stream_id = ? AND seq = ?"),
    entryHash: p("SELECT hash FROM entries WHERE stream_id = ? AND seq = ?"),
    entriesFrom: p(
      `SELECT ${ENTRY_COLUMNS} FROM entries e JOIN streams s ON s.id = e.stream_id
       WHERE e.stream_id = ? AND e.seq >= ? AND e.seq < ? ORDER BY e.seq`,
    ),
    entriesReclaim: p("DELETE FROM entries WHERE stream_id = ? AND seq < ?"),
    receiptInsert: p(
      "INSERT INTO appends (stream_id, first, last, write_id, prev_hash, last_hash, digest, format) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    receiptByWriteId: p(
      "SELECT write_id, first, last, prev_hash, last_hash, digest, format FROM appends WHERE stream_id = ? AND write_id = ?",
    ),
    receiptsReclaim: p("DELETE FROM appends WHERE stream_id = ? AND last < ?"),
    archiveInsert: p("INSERT INTO archives (stream_id, low_water, archived_at) VALUES (?, ?, ?)"),
    archivesDue: p(
      "SELECT stream_id, max(low_water) AS low_water FROM archives WHERE archived_at <= ? GROUP BY stream_id",
    ),
    archivesConsume: p("DELETE FROM archives WHERE stream_id = ? AND low_water <= ?"),
    archivesOldest: p("SELECT min(archived_at) AS at FROM archives"),
    reclaimBacklog: p("SELECT count(*) AS n FROM archives WHERE archived_at <= ?"),
    feedInsert: p(
      "INSERT INTO feed (partition, position, stream_id, seq, stored_at) VALUES (?, ?, ?, ?, ?)",
    ),
    feedPage: p(
      `SELECT f.position, ${ENTRY_COLUMNS} FROM feed f
       JOIN entries e ON e.stream_id = f.stream_id AND e.seq = f.seq
       JOIN streams s ON s.id = f.stream_id
       WHERE f.partition = ? AND f.position >= ? AND f.position < ? ORDER BY f.position LIMIT ?`,
    ),
    feedPagePrefixed: p(
      `SELECT f.position, ${ENTRY_COLUMNS} FROM feed f
       JOIN entries e ON e.stream_id = f.stream_id AND e.seq = f.seq
       JOIN streams s ON s.id = f.stream_id
       WHERE f.partition = ?1 AND f.position >= ?2 AND f.position < ?3
         AND substr(s.name, 1, length(?4)) = ?4 ORDER BY f.position LIMIT ?5`,
    ),
    // stored_at is monotone in position, so the first retained row is one scan past the trimmed prefix.
    feedFirstRetained: p(
      "SELECT position FROM feed WHERE partition = ? AND stored_at > ? ORDER BY position LIMIT 1",
    ),
    feedTrim: p("DELETE FROM feed WHERE partition = ? AND position < ?"),
    feedOldestPerPartition: p(
      `SELECT f.stored_at AS at FROM partitions p
       JOIN feed f ON f.partition = p.partition AND f.position = p.feed_low`,
    ),
  };
}

function toReceipt(row: ReceiptRow | undefined): Receipt | null {
  if (!row) return null;
  return {
    writeId: row.write_id,
    first: row.first,
    last: row.last,
    prevHash: row.prev_hash,
    lastHash: row.last_hash,
    digest: row.digest,
    format: row.format,
  };
}

function toHead(row: StreamRow): Head {
  return {
    next: row.next,
    lastHash: row.last_hash,
    lowWater: row.low_water,
    anchor: row.anchor,
    sealed: row.sealed === 1,
    bytes: row.bytes,
    format: row.format,
  };
}

function toEntry(row: EntryRow): Entry {
  return {
    stream: row.name,
    seq: row.seq,
    type: row.type,
    data: row.data,
    meta: row.meta,
    dataHash: row.data_hash,
    hash: row.hash,
    format: row.format,
    writeId: row.write_id,
    snapshot: row.snapshot === 1,
    storedAt: row.stored_at,
  };
}
