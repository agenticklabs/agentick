import { fork } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  LedgerCorrupt,
  LedgerCursorStale,
  LedgerIncompatible,
  type Cursor,
  type Ledger,
} from "../contract.js";
import { createLedger, DEFAULT_BUDGET } from "../engine.js";
import { MEMORY, sqlite, type SqliteOptions } from "../sqlite.js";
import {
  runLaggingConformance,
  runLedgerSimulation,
  runLedgerStoreConformance,
} from "../testing/index.js";

const dir = mkdtempSync(join(tmpdir(), "ledger-sqlite-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
const file = (): string => join(dir, `store-${files++}.db`);
const generationOf = (path: string): string => `${path}.generation`;
/** A store on its own file, without fsync: the suites are about the seam, not the disk. */
const fileStore = (options: SqliteOptions, path = file()) =>
  sqlite(path, { synchronous: "OFF", sweepIntervalMs: 0, ...options });
const memoryStore = (options: SqliteOptions) => sqlite(MEMORY, { sweepIntervalMs: 0, ...options });

runLedgerStoreConformance("sqlite :memory:", memoryStore);
runLedgerStoreConformance("sqlite file", fileStore);
runLaggingConformance("sqlite :memory:", memoryStore);
runLedgerSimulation("sqlite :memory:", memoryStore, [1, 2, 3, 4, 5, 6]);
runLedgerSimulation("sqlite :memory:", memoryStore, [7, 8, 9], { faults: 0.3, reach: false });
runLedgerSimulation("sqlite file", fileStore, [1, 2, 3], { retention: 4_000, reach: false });

// --- what the suites do not reach --------------------------------------------------------------

const encode = (text: string) => new TextEncoder().encode(text);
const entry = (text: string) => ({ type: "probe.event", data: encode(text) });
const MINUTE = 60 * 1000;

async function appendN(ledger: Ledger, stream: string, n: number, from = 0): Promise<void> {
  for (let i = from; i < from + n; i++) {
    const result = await ledger.append(stream, {
      expect: { next: i },
      entries: [entry(`${stream}#${i}`)],
      writeId: `${stream}-${i}`,
    });
    expect(result.kind).toBe("ok");
  }
}

const cursorOf = async (ledger: Ledger, partition = 0, limit?: number): Promise<Cursor> => {
  const page = await ledger.readAll(partition, null, limit === undefined ? {} : { limit });
  return page.kind === "entries" ? page.next : page.from;
};

const writeIds = async (ledger: Ledger, cursor: Cursor): Promise<string[]> => {
  const page = await ledger.readAll(0, cursor);
  return page.kind === "entries" ? page.entries.map((e) => e.writeId) : [page.kind];
};

const staleFrom = async (ledger: Ledger, cursor: Cursor): Promise<Cursor> => {
  const stale = await ledger.readAll(0, cursor).catch((error: unknown) => error);
  expect(stale).toBeInstanceOf(LedgerCursorStale);
  return (stale as LedgerCursorStale).resumeFrom;
};

describe("sqlite: the file", () => {
  it("declares durability by its synchronous mode", async () => {
    await using full = sqlite(file(), { sweepIntervalMs: 0 });
    await using normal = sqlite(file(), { synchronous: "NORMAL", sweepIntervalMs: 0 });
    await using memory = sqlite(MEMORY, { sweepIntervalMs: 0 });
    expect(full.guarantees.durability).toBe("host");
    expect(normal.guarantees.durability).toBe("process");
    expect(memory.guarantees.durability).toBe("memory");
    expect(full.guarantees.retention).toBe(30 * 24 * 60 * MINUTE);
  });

  it("refuses to open a file under another partition count, store id or schema", async () => {
    const path = file();
    await using store = fileStore({ partitions: 2, storeId: "A" }, path);
    expect(store.guarantees.storeId).toBe("A");
    expect(() => fileStore({ partitions: 3 }, path)).toThrow(LedgerIncompatible);
    expect(() => fileStore({ partitions: 2, storeId: "B" }, path)).toThrow(LedgerIncompatible);
    expect(() => sqlite(MEMORY, { storeId: "a:b" })).toThrow(RangeError);
    expect(() => sqlite(MEMORY, { partitions: 0 })).toThrow(RangeError);
  });

  it("persists heads, entries, feed, cursors and identity across reopen", async () => {
    const path = file();
    let cursor: Cursor;
    let storeId: string;
    {
      await using ledger = createLedger(fileStore({ partitions: 2 }, path));
      storeId = ledger.guarantees.storeId;
      await appendN(ledger, "a/1", 5);
      await appendN(ledger, "b/1", 3);
      cursor = await cursorOf(ledger, 0, 2);
    }
    await using ledger = createLedger(fileStore({ partitions: 2 }, path));
    expect(ledger.guarantees.storeId).toBe(storeId);
    expect((await ledger.health()).epoch.get(0)).toBe(0);
    expect((await ledger.info("a/1"))?.next).toBe(5);
    const read = await ledger.read("a/1", 0, 10);
    expect(read.kind === "entries" && read.entries.length).toBe(5);
    expect((await ledger.readAll(0, cursor)).kind).toBe("entries");
    const names = [
      ...(await ledger.readStreams(0, null)).names,
      ...(await ledger.readStreams(1, null)).names,
    ];
    expect(names.sort()).toEqual(["a/1", "b/1"]);
    expect(readFileSync(generationOf(path), "utf8")).toMatch(/^[0-9a-f]{16}$/);
  });

  it("treats a file reopened without its generation as a lossy failover: epochs move on, nothing is lost", async () => {
    const path = file();
    let atEnd: Cursor;
    {
      await using ledger = createLedger(fileStore({ partitions: 1 }, path));
      await appendN(ledger, "x/1", 4);
      atEnd = await cursorOf(ledger);
    }
    rmSync(generationOf(path));
    {
      await using ledger = createLedger(fileStore({ partitions: 1 }, path));
      expect((await ledger.health()).epoch.get(0)).toBe(1);
      const page = await ledger.readAll(0, atEnd);
      expect(page.kind === "entries" && page.caughtUp).toBe(true);
      expect((await ledger.info("x/1"))?.epoch).toBe(1);
    }
    await using again = createLedger(fileStore({ partitions: 1 }, path));
    expect((await again.health()).epoch.get(0)).toBe(1);
  });

  it("a cursor from the original is stale on a copy that diverged, and resumes from the fork", async () => {
    const path = file();
    const copy = file();
    let late: Cursor;
    let atCopy: Cursor;
    {
      await using ledger = createLedger(fileStore({ partitions: 1 }, path));
      await appendN(ledger, "y/1", 5);
      atCopy = await cursorOf(ledger);
    }
    copyFileSync(path, copy); // the WAL was checkpointed into the file on close; the generation file stays behind
    {
      await using ledger = createLedger(fileStore({ partitions: 1 }, path));
      await appendN(ledger, "y/1", 5, 5);
      late = await cursorOf(ledger);
    }
    await using restored = createLedger(fileStore({ partitions: 1 }, copy));
    expect((await restored.health()).epoch.get(0)).toBe(1);
    expect((await restored.info("y/1"))?.next).toBe(5);
    const resumed = await restored.readAll(0, await staleFrom(restored, late));
    expect(resumed.kind === "entries" && resumed.caughtUp).toBe(true);
    const fine = await restored.readAll(0, atCopy);
    expect(fine.kind === "entries" && fine.caughtUp).toBe(true);
  });

  it("a cursor from the original's later epoch is stale on a restored copy that reached the same epoch number", async () => {
    const path = file();
    const backup = file();
    let late: Cursor;
    {
      await using ledger = createLedger(fileStore({ partitions: 1 }, path));
      await appendN(ledger, "y/1", 5);
    }
    copyFileSync(path, backup);
    {
      const store = fileStore({ partitions: 1 }, path);
      await using ledger = createLedger(store);
      await appendN(ledger, "y/1", 5, 5);
      expect(await store.fence(0)).toBe(1);
      await appendN(ledger, "y/1", 2, 10);
      late = await cursorOf(ledger); // epoch 1, position 12
    }
    await using restored = createLedger(fileStore({ partitions: 1 }, backup));
    expect((await restored.health()).epoch.get(0)).toBe(1);
    await appendN(restored, "z/1", 7); // positions 5..11: the feed reaches 12 as well
    const resumed = await staleFrom(restored, late);
    expect((await writeIds(restored, resumed))[0]).toBe("z/1-0");
  });

  it("carries a lineage's own loss into a failover to a newer replica: what it regrew below the replica's end stays stale", async () => {
    const path = file();
    const older = file();
    const newer = file();
    let atFive: Cursor;
    {
      await using ledger = createLedger(fileStore({ partitions: 1 }, path));
      await appendN(ledger, "x/1", 3);
    }
    copyFileSync(path, older);
    {
      await using ledger = createLedger(fileStore({ partitions: 1 }, path));
      await appendN(ledger, "x/1", 2, 3);
      atFive = await cursorOf(ledger);
    }
    copyFileSync(path, newer);
    copyFileSync(older, path);
    rmSync(generationOf(path));
    const store = fileStore({ partitions: 1 }, path);
    await using ledger = createLedger(store);
    expect((await ledger.health()).epoch.get(0)).toBe(1);
    await appendN(ledger, "d/1", 2); // positions 3 and 4 again, with other content
    const regrown = await cursorOf(ledger);
    const belowRegrowth = await cursorOf(ledger, 0, 3);
    store.failover(newer);
    expect((await ledger.health()).epoch.get(0)).toBe(2);
    const fine = await ledger.readAll(0, atFive);
    expect(fine.kind === "entries" && fine.caughtUp).toBe(true);
    expect(await writeIds(ledger, await staleFrom(ledger, regrown))).toEqual(["x/1-3", "x/1-4"]);
    expect(await writeIds(ledger, belowRegrowth)).toEqual(["x/1-3", "x/1-4"]);
  });

  it("refuses a replica of another store", async () => {
    const other = file();
    {
      await using foreign = fileStore({ partitions: 1 }, other);
      void foreign;
    }
    await using store = fileStore({ partitions: 1 });
    expect(() => store.failover(other)).toThrow(LedgerIncompatible);
    expect((await store.health()).epoch.get(0)).toBe(0);
  });

  it("a cursor from an epoch not reached, or from a lineage it does not know, is stale from the oldest retained", async () => {
    await using ledger = createLedger(memoryStore({ partitions: 1 }));
    await appendN(ledger, "u/1", 2);
    const parts = (await cursorOf(ledger)).split(":");
    const ahead = [...parts.slice(0, 4), String(Number(parts[4]) + 1), parts[5]].join(":");
    const unknown = [...parts.slice(0, 3), "0123456789abcdef", ...parts.slice(4)].join(":");
    for (const cursor of [ahead, unknown] as Cursor[]) {
      expect(await writeIds(ledger, await staleFrom(ledger, cursor))).toEqual(["u/1-0", "u/1-1"]);
    }
    const past = [...parts.slice(0, 5), "3"].join(":") as Cursor;
    await expect(ledger.readAll(0, past)).rejects.toMatchObject({ code: "invalid-cursor" });
  });

  it("serves a second handle through a lost generation: the epoch is read, never cached", async () => {
    const path = file();
    await using ledger = createLedger(fileStore({ partitions: 1 }, path));
    await appendN(ledger, "z/1", 1);
    const other = fileStore({ partitions: 1 }, path);
    await other.loseGeneration();
    await other[Symbol.asyncDispose]();
    expect((await ledger.info("z/1"))?.epoch).toBe(1);
    await appendN(ledger, "z/1", 1, 1);
  });

  it("refuses to serve once the generation beside it is not the one inside: the file changed under the handle", async () => {
    const path = file();
    await using ledger = createLedger(fileStore({ partitions: 1, sweepIntervalMs: 5 }, path));
    await appendN(ledger, "z/1", 1);
    writeFileSync(generationOf(path), "another-copy's-generation");
    await new Promise((resolve) => setTimeout(resolve, 30));
    await expect(ledger.info("z/1")).rejects.toBeInstanceOf(LedgerCorrupt);
  });

  it("lists streams at scale, every name once, in byte order", async () => {
    await using ledger = createLedger(memoryStore({ partitions: 1 }));
    const names = new Set<string>();
    for (let i = 0; i < 1500; i++) names.add(`s/${i.toString(36)}`);
    for (const name of ["s/é", "s/\u{1F600}", "s/ﬁ"]) names.add(name);
    for (const name of names) {
      const result = await ledger.append(name, {
        expect: { next: 0 },
        entries: [entry(name)],
        writeId: `w-${name}`,
      });
      expect(result.kind).toBe("ok");
    }
    const listed: string[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await ledger.readStreams(0, after, 100);
      listed.push(...page.names);
      if (page.atEnd) break;
      after = page.names[page.names.length - 1]!;
    }
    expect(listed).toHaveLength(names.size);
    expect(listed).toEqual(
      [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
    );
  });

  it("trims the feed and reclaims archived appends on the real clock, from any later call", async () => {
    const store = fileStore({ partitions: 1, retention: 500 });
    await using ledger = createLedger(store, { budget: { ...DEFAULT_BUDGET, deadlineMs: 100 } });
    await appendN(ledger, "t/1", 3);
    const early = await cursorOf(ledger, 0, 1);
    const snapshot = await ledger.append("t/1", {
      expect: { next: 3 },
      entries: [{ type: "probe.snapshot", data: encode("fold of 0..2") }],
      writeId: "t/1-snapshot",
      archivePrior: true,
    });
    expect(snapshot.kind).toBe("ok");
    expect((await ledger.health()).sweptAt).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect((await ledger.health()).reclaimBacklog).toBe(1);
    expect((await ledger.readAll(0, early)).kind).toBe("trimmed");
    const health = await ledger.health();
    expect(health.reclaimBacklog).toBe(0);
    expect(health.sweptAt).not.toBeNull();
    expect(
      await ledger.append("t/1", { expect: { next: 1 }, entries: [entry("x")], writeId: "t/1-1" }),
    ).toMatchObject({ kind: "archived" });
    expect((await ledger.read("t/1", 0)).kind).toBe("archived");
    const rest = await ledger.read("t/1", 3);
    expect(rest.kind === "entries" && rest.entries.length).toBe(1);
    expect(store.sweep()).toEqual({ reclaimedAppends: 0, trimmedRows: 0 });
  });

  it("holds stamps and the sweep to the monotonic clock when the wall clock jumps ahead, and re-anchors past an hour", async () => {
    const store = fileStore({ partitions: 1, retention: 10_000 });
    await using ledger = createLedger(store, { budget: { ...DEFAULT_BUDGET, deadlineMs: 5_000 } });
    await appendN(ledger, "j/1", 2);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 30 * MINUTE;
      expect(store.sweep()).toEqual({ reclaimedAppends: 0, trimmedRows: 0 });
      expect((await store.health()).clockSkewMs).toBeGreaterThan(29 * MINUTE);
      await appendN(ledger, "j/1", 1, 2); // stamped at the held clock, not the jumped one
      expect((await store.health()).stampsAheadMs).toBeLessThan(50);
      Date.now = () => realNow() + 120 * MINUTE;
      expect((await store.health()).clockSkewMs).toBeLessThan(50);
      expect(store.sweep().trimmedRows).toBe(3);
      await appendN(ledger, "j/1", 1, 3); // stamped two hours ahead
    } finally {
      Date.now = realNow;
    }
    const after = await store.health();
    expect(after.clockSkewMs).toBe(0);
    expect(after.stampsAheadMs).toBeGreaterThan(115 * MINUTE);
    expect((await ledger.read("j/1", 0)).kind).toBe("entries");
    expect((await sqlite(MEMORY, { now: () => 0 }).health()).clockSkewMs).toBeNull();
  });
});

describe("sqlite: other connections", () => {
  const tsx = createRequire(import.meta.url).resolve("tsx/esm");

  it("serialises appends from two processes through the compare-and-set", async () => {
    const path = file();
    const appends = 100;
    const run = (id: number) =>
      new Promise<{ positions: number[]; backoffs: number }>((resolve, reject) => {
        const worker = fork(
          new URL("./sqlite.worker.ts", import.meta.url).pathname,
          [path, String(id), String(appends)],
          { execArgv: ["--import", tsx], stdio: ["ignore", "ignore", "inherit", "ipc"] },
        );
        worker.once("message", (result) =>
          resolve(result as { positions: number[]; backoffs: number }),
        );
        worker.once("error", reject);
        worker.once("exit", (code) => code !== 0 && reject(new Error(`worker ${id} exit ${code}`)));
      });
    const [a, b] = await Promise.all([run(1), run(2)]);
    expect([...a.positions, ...b.positions].sort((x, y) => x - y)).toEqual(
      Array.from({ length: 2 * appends }, (_, i) => i),
    );
    expect(a.backoffs + b.backoffs).toBeLessThan(2 * appends);
    await using ledger = createLedger(fileStore({ partitions: 4 }, path));
    expect((await ledger.info("inbox/shared"))?.next).toBe(2 * appends);
    let from = 0;
    for (;;) {
      const page = await ledger.read("inbox/shared", from, 100); // verifies the chain
      expect(page.kind).toBe("entries");
      if (page.kind !== "entries" || page.atHead) break;
      from = page.next;
    }
    expect((await ledger.info("own/1"))?.next).toBe(appends);
    expect((await ledger.info("own/2"))?.next).toBe(appends);
  }, 60_000);

  it("wakes a waiter in this process for a commit made by another connection", async () => {
    const path = file();
    await using ledger = createLedger(fileStore({ partitions: 1, pollMs: 20 }, path));
    await using writer = createLedger(fileStore({ partitions: 1 }, path));
    const woken = ledger.wait(new Map([[0, null]]));
    await appendN(writer, "c/1", 1);
    const ready = await Promise.race([
      woken,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1_000)),
    ]);
    expect(ready).toEqual([0]);
  });
});
