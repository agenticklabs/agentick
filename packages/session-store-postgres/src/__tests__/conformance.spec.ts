/**
 * `postgresSessionStore` against the shared `runSessionStoreConformance` suite
 * on a REAL Postgres, gated on `SESSIONS_PG_URL` like the sibling adapters:
 * absent, the suite registers as skipped. Each store gets a fresh table;
 * `afterAll` drops them.
 */

import { afterAll } from "vitest";
import { Pool } from "pg";
import { runSessionStoreConformance } from "@agentick/session/testing";

import { postgresSessionStore } from "../store.ts";

const url = process.env.SESSIONS_PG_URL;
const pool = url ? new Pool({ connectionString: url }) : undefined;
const tables: string[] = [];
let counter = 0;

afterAll(async () => {
  if (!pool) return;
  for (const t of tables) await pool.query(`DROP TABLE IF EXISTS "${t.replace(/"/g, '""')}"`);
  await pool.end();
});

runSessionStoreConformance({
  label: url ? "postgres" : "postgres (skipped: SESSIONS_PG_URL unset)",
  skip: pool === undefined,
  factory: () => {
    const table = `agentick_sessions_test_${process.pid}_${++counter}`;
    tables.push(table);
    return postgresSessionStore({ executor: pool!, table, migrate: "create-if-absent" });
  },
});
