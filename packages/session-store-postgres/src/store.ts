/**
 * `postgresSessionStore` — the durable {@link SessionStore}: session records,
 * owners included, survive a restart. The owner record is what the gateway's
 * target rule reads, so a durable timeline needs a durable session store beside
 * it (a gateway that authenticates refuses the pair otherwise).
 *
 * Reads reconstruct the record from `payload` alone; the projection columns are
 * written on every `put` and never read back.
 */

import type { Pool as PgPool } from "pg";

import type {
  CollectionMutation,
  CursorPage,
  PageRequest,
  SessionRecord,
  SessionStatus,
  SessionStore,
  SessionStoreQuery,
  StoreCtx,
} from "@agentick/spec";
import { DEFAULT_SESSION_PAGE_SIZE } from "@agentick/spec";

import {
  DEFAULT_COLUMNS,
  DEFAULT_TABLE,
  postgresSessionSchemaSql,
  quoteIdent,
  SCHEMA_VERSION,
  type SessionColumns,
} from "./schema.ts";

/** The subset of `pg.Pool` this adapter uses. */
export interface QueryExecutor {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ readonly rows: ReadonlyArray<Record<string, unknown>> }>;
}

/** `jsonb` encode/decode with schema-on-read versioning. Default identity. */
export interface SessionCodec {
  encode(record: SessionRecord): unknown;
  decode(payload: unknown, schemaVer: number): SessionRecord;
}

export interface PostgresSessionStoreOptions {
  /** BYO connection. The adapter never creates, owns, or closes a pool. */
  readonly executor: PgPool | QueryExecutor;
  /** Default `"agentick_sessions"`. */
  readonly table?: string;
  readonly columns?: Partial<SessionColumns>;
  readonly codec?: SessionCodec;
  /** `"off"` (default) never runs DDL; `"create-if-absent"` runs it once, lazily. */
  readonly migrate?: "off" | "create-if-absent";
}

const IDENTITY_CODEC: SessionCodec = {
  encode: (record) => record,
  decode: (payload) => payload as SessionRecord,
};

const TERMINAL_STATUSES: readonly SessionStatus[] = ["closed", "completed", "failed"];

const CURSOR_TAG = "ps1";

function encodeCursor(record: SessionRecord): string {
  return `${CURSOR_TAG}:${record.updatedAt}:${encodeURIComponent(record.id)}`;
}

function decodeCursor(cursor: string | undefined): { updatedAt: number; id: string } | undefined {
  const [tag, updatedAt, id, ...rest] = cursor?.split(":") ?? [];
  if (tag !== CURSOR_TAG || id === undefined || rest.length > 0) return undefined;
  const at = Number(updatedAt);
  if (!Number.isFinite(at)) return undefined;
  try {
    return { updatedAt: at, id: decodeURIComponent(id) };
  } catch {
    return undefined;
  }
}

// TODO(store-phase-B): ctx.opId idempotency and ctx.principal scoping — every
// data method accepts the StoreCtx and ignores it, as the sibling adapters do.
class PostgresSessionStore implements SessionStore {
  readonly backend = "postgres" as const;

  private readonly exec: QueryExecutor;
  private readonly table: string;
  private readonly cols: SessionColumns;
  private readonly q: { table: string } & Record<keyof SessionColumns, string>;
  private readonly codec: SessionCodec;
  private readonly migrate: "off" | "create-if-absent";
  private migrated?: Promise<void>;

  constructor(options: PostgresSessionStoreOptions) {
    this.exec = options.executor;
    this.table = options.table ?? DEFAULT_TABLE;
    this.cols = { ...DEFAULT_COLUMNS, ...options.columns };
    this.codec = options.codec ?? IDENTITY_CODEC;
    this.migrate = options.migrate ?? "off";
    const quoted = Object.fromEntries(
      Object.entries(this.cols).map(([k, v]) => [k, quoteIdent(v)]),
    ) as Record<keyof SessionColumns, string>;
    this.q = { table: quoteIdent(this.table), ...quoted };
  }

  private async run(text: string, values: readonly unknown[] = []) {
    if (this.migrate === "create-if-absent") {
      await (this.migrated ??= this.exec
        .query(postgresSessionSchemaSql(this.table, this.cols))
        .then(() => undefined));
    }
    return (await this.exec.query(text, values)).rows;
  }

  private toRecord(row: Record<string, unknown>): SessionRecord {
    return this.codec.decode(
      row[this.cols.payload],
      Number(row[this.cols.schemaVer] ?? SCHEMA_VERSION),
    );
  }

  private get selectRecord(): string {
    return `SELECT ${this.q.payload}, ${this.q.schemaVer} FROM ${this.q.table}`;
  }

  async put(record: SessionRecord, _ctx: StoreCtx): Promise<void> {
    const q = this.q;
    const projected = [
      [q.appId, record.appId ?? null],
      [q.status, record.status],
      [q.principal, record.principal ?? null],
      [q.fromSessionId, record.from?.sessionId ?? null],
      [q.anchored, record.from?.anchored ?? false],
      [q.internal, record.internal ?? false],
      [q.updatedAt, record.updatedAt],
      [q.payload, this.codec.encode(record)],
      [q.schemaVer, SCHEMA_VERSION],
    ] as const;
    const columns = [q.sessionId, ...projected.map(([column]) => column)];
    await this.run(
      `INSERT INTO ${q.table} (${columns.join(", ")})` +
        ` VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})` +
        ` ON CONFLICT (${q.sessionId}) DO UPDATE SET ` +
        projected.map(([column]) => `${column} = EXCLUDED.${column}`).join(", "),
      [record.id, ...projected.map(([, value]) => value)],
    );
  }

  async get(id: string, _ctx: StoreCtx): Promise<SessionRecord | undefined> {
    const rows = await this.run(`${this.selectRecord} WHERE ${this.q.sessionId} = $1`, [id]);
    return rows[0] !== undefined ? this.toRecord(rows[0]) : undefined;
  }

  async list(query: SessionStoreQuery | undefined, _ctx: StoreCtx) {
    const { where, values } = this.where(query);
    const rows = await this.run(`${this.selectRecord}${where} ${this.orderBy}`, values);
    return rows.map((row) => this.toRecord(row));
  }

  /** A keyset over the canonical order: `updated_at DESC, id ASC`. */
  async page(
    query: SessionStoreQuery | undefined,
    page: PageRequest,
    _ctx: StoreCtx,
  ): Promise<CursorPage<SessionRecord>> {
    const after = decodeCursor(page.cursor);
    const { where, values } = this.where(query, after);
    const size =
      page.limit !== undefined && Number.isFinite(page.limit) && page.limit > 0
        ? Math.floor(page.limit)
        : DEFAULT_SESSION_PAGE_SIZE;
    values.push(size + 1);
    const rows = await this.run(
      `${this.selectRecord}${where} ${this.orderBy} LIMIT $${values.length}`,
      values,
    );
    const items = rows.slice(0, size).map((row) => this.toRecord(row));
    const last = items[items.length - 1];
    return rows.length > size && last !== undefined
      ? { items, nextCursor: encodeCursor(last) }
      : { items };
  }

  async delete(id: string, _ctx: StoreCtx): Promise<void> {
    await this.run(`DELETE FROM ${this.q.table} WHERE ${this.q.sessionId} = $1`, [id]);
  }

  /** Drop ENDED records last updated before `before`; a dormant session is never pruned. */
  async prune(before: number, _ctx: StoreCtx): Promise<void> {
    await this.run(
      `DELETE FROM ${this.q.table} WHERE ${this.q.updatedAt} < $1 AND ${this.q.status} = ANY($2::text[])`,
      [before, TERMINAL_STATUSES],
    );
  }

  query(query: SessionStoreQuery | undefined, ctx: StoreCtx) {
    return this.list(query, ctx);
  }

  mutate(m: CollectionMutation<SessionRecord>, ctx: StoreCtx): Promise<void> {
    return "put" in m ? this.put(m.put, ctx) : this.delete(m.delete, ctx);
  }

  private get orderBy(): string {
    return `ORDER BY ${this.q.updatedAt} DESC, ${this.q.sessionId} COLLATE "C" ASC`;
  }

  private where(
    query: SessionStoreQuery | undefined,
    after?: { updatedAt: number; id: string },
  ): { where: string; values: unknown[] } {
    const q = this.q;
    const clauses: string[] = [];
    const values: unknown[] = [];
    const bind = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    if (query?.appId !== undefined) clauses.push(`${q.appId} = ${bind(query.appId)}`);
    if (query?.status !== undefined) {
      const statuses = Array.isArray(query.status) ? query.status : [query.status];
      clauses.push(`${q.status} = ANY(${bind(statuses)}::text[])`);
    }
    if (query?.fromSessionId !== undefined) {
      clauses.push(`${q.fromSessionId} = ${bind(query.fromSessionId)}`);
    }
    if (query?.anchored !== undefined) clauses.push(`${q.anchored} = ${bind(query.anchored)}`);
    if (query?.internal !== undefined) clauses.push(`${q.internal} = ${bind(query.internal)}`);
    if (query?.updatedAfter !== undefined) {
      clauses.push(`${q.updatedAt} >= ${bind(query.updatedAfter)}`);
    }
    if (query?.principal !== undefined) {
      clauses.push(`(${q.principal} = ${bind(query.principal)} OR ${q.principal} IS NULL)`);
    }
    if (after !== undefined) {
      const at = bind(after.updatedAt);
      clauses.push(
        `(${q.updatedAt} < ${at} OR (${q.updatedAt} = ${at} AND ${q.sessionId} COLLATE "C" > ${bind(after.id)}))`,
      );
    }
    return { where: clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "", values };
  }
}

/** A Postgres-backed {@link SessionStore}. BYO pool via `executor`. */
export function postgresSessionStore(options: PostgresSessionStoreOptions): SessionStore {
  return new PostgresSessionStore(options);
}
