# @agentick/session-store-postgres

**Session records that survive a restart, owners included.** `postgresSessionStore` persists the app's session registry — every `SessionRecord`, with the principal that owns it — to Postgres. The record is what lists threads, what resumes a paged-out session, and what the gateway's authorization gate reads to decide whose session a call names.

The bundled `InMemorySessionStore` forgets every record when the process exits. That is fine until some other state outlives it: with a durable timeline and in-memory records, a restart keeps each conversation's history and loses its owner. A gateway whose transports authenticate refuses that pairing at `createApp` with `PartialDurabilityError`; this package is the fix it names.

## Install

```bash
npm install @agentick/session-store-postgres pg
```

## Quick start

Bring your own pool; the adapter never creates or closes one:

```ts
import { Pool } from "pg";
import { defineTimeline } from "@agentick/timeline";
import { postgresTimelineStore } from "@agentick/timeline-postgres";
import { postgresSessionStore } from "@agentick/session-store-postgres";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

await gateway.createApp(<Agent />, {
  appId: "chat",
  options: {
    timeline: defineTimeline({ store: postgresTimelineStore({ executor: pool }) }),
    sessions: { store: postgresSessionStore({ executor: pool }) },
  },
});
```

Apply the schema with your own migration tooling:

```ts
import { postgresSessionSchemaSql } from "@agentick/session-store-postgres";

await pool.query(postgresSessionSchemaSql());
```

```sql
CREATE TABLE IF NOT EXISTS "agentick_sessions" (
  "session_id"      text PRIMARY KEY,
  "app_id"          text,
  "status"          text NOT NULL,
  "principal"       text,
  "from_session_id" text,
  "anchored"        boolean NOT NULL DEFAULT false,
  "internal"        boolean NOT NULL DEFAULT false,
  "updated_at"      bigint NOT NULL,
  "payload"         jsonb NOT NULL,
  "schema_ver"      int NOT NULL DEFAULT 1,
  "created_at"      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "agentick_sessions_recency_idx" ON "agentick_sessions" ("updated_at" DESC, "session_id" COLLATE "C");
CREATE INDEX IF NOT EXISTS "agentick_sessions_app_idx" ON "agentick_sessions" ("app_id", "updated_at" DESC);
CREATE INDEX IF NOT EXISTS "agentick_sessions_principal_idx" ON "agentick_sessions" ("principal");
CREATE INDEX IF NOT EXISTS "agentick_sessions_from_idx" ON "agentick_sessions" ("from_session_id");
```

Or let the adapter create it once, lazily: `postgresSessionStore({ executor: pool, migrate: "create-if-absent" })`.

## Project, don't translate

`payload` holds the whole record. Every other column is a projection written on each `put` so a query can filter and order without reading payloads, and never read back into a record.

| Column                 | Serves                                                                    |
| ---------------------- | ------------------------------------------------------------------------- |
| `payload`              | The record. Reads reconstruct from it alone                               |
| `session_id`           | Primary key, the upsert target, and the order's tiebreak (`COLLATE "C"`)  |
| `app_id`               | `list({ appId })`                                                         |
| `status`               | `list({ status })` and the ended-only `prune`                             |
| `principal`            | `list({ principal })` as `(principal = $n OR principal IS NULL)` (ADR 48) |
| `from_session_id`      | `list({ fromSessionId })` — one level of the session graph                |
| `anchored`, `internal` | The two ADR 100 dispositions; unstamped records project as `false`        |
| `updated_at`           | The canonical order (`updated_at DESC, id ASC`), `updatedAfter`, `prune`  |

## Paging

`page(query, { cursor, limit })` is a keyset over the canonical order, served by the recency index: `WHERE (updated_at < $u OR (updated_at = $u AND session_id > $id)) ORDER BY updated_at DESC, session_id LIMIT n + 1`. Filters, the principal scope included, run inside the statement, so a page is never shortened by rows the caller could not see. A cursor that does not decode answers page one.

## API

### `postgresSessionStore(options): SessionStore`

| Option     | Type                          | Default               | Description                                                |
| ---------- | ----------------------------- | --------------------- | ---------------------------------------------------------- |
| `executor` | `pg.Pool \| QueryExecutor`    | **required**          | BYO connection. Never created, never closed by the adapter |
| `table`    | `string`                      | `"agentick_sessions"` | Table name                                                 |
| `columns`  | `Partial<SessionColumns>`     | snake_case            | Map the logical columns onto an existing table             |
| `codec`    | `SessionCodec`                | identity              | `jsonb` encode/decode plus schema-on-read migration        |
| `migrate`  | `"off" \| "create-if-absent"` | `"off"`               | `"create-if-absent"` runs the DDL once, lazily             |

`backend` is `"postgres"` — the label the gateway's partial-durability check reads.

### Other exports

`postgresSessionSchemaSql(table?, columns?)`, `DEFAULT_TABLE`, `DEFAULT_COLUMNS`, `SCHEMA_VERSION`, and the `SessionColumns` / `SessionCodec` / `QueryExecutor` types.

## Patterns

**Sessions.** [@agentick/session](../session) owns `InMemorySessionStore` and `runSessionStoreConformance`. [@agentick/spec](../spec) owns `SessionRecord`, `SessionStore`, `SessionStoreQuery` and the canonical session order.

**Siblings.** [@agentick/timeline-postgres](../timeline-postgres) and [@agentick/tasks-store-postgres](../tasks-store-postgres) share the BYO-pool discipline, the projection rule and the `migrate` switch.

## Roadmap & known gaps

- **No per-operation SQL overrides.** The sibling adapters take a `sql` bag for partitioned or row-level-tenancy schemas; this one maps columns and codecs only.
- **`StoreCtx` is accepted and ignored.** No write is deduped on `ctx.opId`; no read is scoped by `ctx.principal` (`TODO(store-phase-B)`).
- **Nothing schedules `prune`.** It deletes ended records (`closed`, `completed`, `failed`) older than a cutoff; call it from your own reaper. A pruned record's history, if kept elsewhere, becomes a session whose owner is lost.

## Verified by

- `src/__tests__/conformance.spec.ts` — `runSessionStoreConformance` against a real Postgres, gated on `SESSIONS_PG_URL` (skipped without it): round-trip, upsert, every `list` filter and their composition, the canonical page order, a full walk, a walk under concurrent writes, principal scoping inside the page, an undecodable cursor, cursor clearing at the end, delete, and ended-only prune. Validated against Postgres 16.
- `src/__tests__/restart.spec.ts` — a record written through one adapter instance is read, owner intact, by a fresh instance over the same table, and a different principal's `list` does not see it.
