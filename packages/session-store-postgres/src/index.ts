/**
 * `@agentick/session-store-postgres` — the durable {@link SessionStore}.
 *
 * ```ts
 * import { Pool } from "pg";
 * import { postgresSessionStore } from "@agentick/session-store-postgres";
 *
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 * createApp(App, { sessions: { store: postgresSessionStore({ executor: pool }) } });
 * ```
 */

export {
  postgresSessionStore,
  type PostgresSessionStoreOptions,
  type QueryExecutor,
  type SessionCodec,
} from "./store.ts";

export {
  DEFAULT_COLUMNS,
  DEFAULT_TABLE,
  postgresSessionSchemaSql,
  SCHEMA_VERSION,
  type SessionColumns,
} from "./schema.ts";
