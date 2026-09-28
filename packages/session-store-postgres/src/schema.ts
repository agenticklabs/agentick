/**
 * Column mapping + default DDL for the Postgres {@link SessionStore} adapter.
 * `payload` holds the whole {@link SessionRecord}; every other column is a
 * projection written on each `put` so a query can filter and order without
 * reading payloads.
 */

/** Logical → physical column names. Adopters map onto an existing table. */
export interface SessionColumns {
  /** Primary key — the session id. Default `"session_id"`. */
  readonly sessionId: string;
  readonly appId: string;
  readonly status: string;
  /** Owning principal; `NULL` when the session asserts no ownership. */
  readonly principal: string;
  /** `from.sessionId` — one level of the session graph. */
  readonly fromSessionId: string;
  /** `from.anchored`, `false` for a root. */
  readonly anchored: string;
  /** `internal`, `false` when unstamped. */
  readonly internal: string;
  /** Last activity, ms-epoch (`bigint`) — the order key and the prune cutoff. */
  readonly updatedAt: string;
  /** The authoritative record (`jsonb`). */
  readonly payload: string;
  readonly schemaVer: string;
  readonly createdAt: string;
}

export const DEFAULT_TABLE = "agentick_sessions";

export const DEFAULT_COLUMNS: SessionColumns = {
  sessionId: "session_id",
  appId: "app_id",
  status: "status",
  principal: "principal",
  fromSessionId: "from_session_id",
  anchored: "anchored",
  internal: "internal",
  updatedAt: "updated_at",
  payload: "payload",
  schemaVer: "schema_ver",
  createdAt: "created_at",
};

/** The schema version stamped on every row written by this adapter. */
export const SCHEMA_VERSION = 1;

/** Double-quote a (trusted, config-time) SQL identifier. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Default DDL, for your own migration tooling or `migrate: "create-if-absent"`.
 * The recency index serves the canonical order (`updated_at DESC, id ASC`) the
 * cursored read walks; ids order bytewise (`COLLATE "C"`), matching the
 * framework's string comparison.
 */
export function postgresSessionSchemaSql(
  table: string = DEFAULT_TABLE,
  columns: SessionColumns = DEFAULT_COLUMNS,
): string {
  const t = quoteIdent(table);
  const c = Object.fromEntries(
    Object.entries(columns).map(([k, v]) => [k, quoteIdent(v)]),
  ) as unknown as SessionColumns;
  const index = (suffix: string) => quoteIdent(`${table}_${suffix}`);
  return [
    `CREATE TABLE IF NOT EXISTS ${t} (`,
    `  ${c.sessionId} text PRIMARY KEY,`,
    `  ${c.appId} text,`,
    `  ${c.status} text NOT NULL,`,
    `  ${c.principal} text,`,
    `  ${c.fromSessionId} text,`,
    `  ${c.anchored} boolean NOT NULL DEFAULT false,`,
    `  ${c.internal} boolean NOT NULL DEFAULT false,`,
    `  ${c.updatedAt} bigint NOT NULL,`,
    `  ${c.payload} jsonb NOT NULL,`,
    `  ${c.schemaVer} int NOT NULL DEFAULT ${SCHEMA_VERSION},`,
    `  ${c.createdAt} timestamptz NOT NULL DEFAULT now()`,
    `);`,
    `CREATE INDEX IF NOT EXISTS ${index("recency_idx")} ON ${t} (${c.updatedAt} DESC, ${c.sessionId} COLLATE "C");`,
    `CREATE INDEX IF NOT EXISTS ${index("app_idx")} ON ${t} (${c.appId}, ${c.updatedAt} DESC);`,
    `CREATE INDEX IF NOT EXISTS ${index("principal_idx")} ON ${t} (${c.principal});`,
    `CREATE INDEX IF NOT EXISTS ${index("from_idx")} ON ${t} (${c.fromSessionId});`,
  ].join("\n");
}
