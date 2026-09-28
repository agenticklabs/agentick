/**
 * `@agentick/timeline-postgres` — Postgres {@link TimelineStore}
 * adapter (the cloud pole).
 *
 * The shared source of truth across stateless replicas: any node
 * rehydrates a session with `read(sessionId)`. BYO `pg.Pool`; DB-assigned
 * `bigint IDENTITY` `seq`; opaque `jsonb` payloads; schema escape hatches.
 *
 * ```ts
 * import { Pool } from "pg";
 * import { createApp } from "@agentick/app";
 * import { postgresTimelineStore } from "@agentick/timeline-postgres";
 *
 * const pool = new Pool({ connectionString: process.env.DATABASE_URL });
 * createApp(Agent, {
 *   model,
 *   timeline: { store: postgresTimelineStore({ executor: pool }) },
 * });
 * ```
 *
 * The adapter implements `TimelineStore` directly via a factory — the `CredentialsStore` shape.
 */

export {
  postgresTimelineStore,
  type PostgresTimelineStoreOptions,
  type QueryExecutor,
  type SqlQuery,
  type TimelineCodec,
  type TimelineSqlOverrides,
} from "./store.js";

export {
  DEFAULT_COLUMNS,
  DEFAULT_TABLE,
  postgresTimelineSchemaSql,
  SCHEMA_VERSION,
  type TimelineColumns,
} from "./schema.js";
