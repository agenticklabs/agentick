/**
 * The reason the adapter exists: a record, owner included, written through one
 * adapter instance is read back by a fresh one over the same table — what a
 * restarted gateway's target rule reads. Gated on `SESSIONS_PG_URL`.
 */

import { afterAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { stubStoreCtx } from "@agentick/store";

import { postgresSessionStore } from "../store.ts";

const url = process.env.SESSIONS_PG_URL;
const pool = url ? new Pool({ connectionString: url }) : undefined;
const table = `agentick_sessions_restart_${process.pid}`;

afterAll(async () => {
  if (!pool) return;
  await pool.query(`DROP TABLE IF EXISTS "${table}"`);
  await pool.end();
});

describe.skipIf(pool === undefined)("postgresSessionStore — across a restart", () => {
  it("a fresh adapter over the same table reads the owner a previous one wrote", async () => {
    const before = postgresSessionStore({ executor: pool!, table, migrate: "create-if-absent" });
    await before.put(
      {
        id: "s1",
        appId: "chat",
        principal: "alice",
        status: "idle",
        createdAt: 1,
        updatedAt: 1,
        executionCount: 0,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      },
      stubStoreCtx(),
    );

    const after = postgresSessionStore({ executor: pool!, table });
    expect((await after.get("s1", stubStoreCtx()))?.principal).toBe("alice");
    expect(
      (await after.list({ principal: "bob" }, stubStoreCtx())).map((record) => record.id),
    ).toEqual([]);
  });
});
