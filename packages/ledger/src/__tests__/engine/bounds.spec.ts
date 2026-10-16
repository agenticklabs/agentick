import { describe, expect, it } from "vitest";

import { LedgerAmbiguous, LedgerMisuse, LedgerUnavailable, type Cursor } from "../../contract.js";
import { createLedger, DEFAULT_BUDGET } from "../../engine.js";
import { memory } from "../../memory.js";
import { any, fast, scripted } from "./fixtures.js";

describe("engine: bounds are refused before anything is sent", () => {
  it("refuses an append over the in-flight byte budget, and accepts one exactly at it", async () => {
    let commits = 0;
    const store = scripted({ commit: async () => (commits++, true) });
    const ledger = createLedger(store, { budget: { ...DEFAULT_BUDGET, inFlightBytes: 6 } });
    const first = ledger.append("s/a", any("w-1", "123456"));
    await expect(ledger.append("s/b", any("w-2", "1"))).rejects.toMatchObject({
      code: "unavailable",
      stream: "s/b",
    });
    expect((await first).kind).toBe("ok");
    expect(commits).toBe(1);
    expect((await ledger.append("s/b", any("w-3", "123456"))).kind).toBe("ok");
  });

  it("refuses an append past a stream's lane depth", async () => {
    const ledger = createLedger(memory(), { budget: { ...DEFAULT_BUDGET, laneDepth: 2 } });
    const first = ledger.append("s/a", any("w-1"));
    const second = ledger.append("s/a", any("w-2"));
    await expect(ledger.append("s/a", any("w-3"))).rejects.toBeInstanceOf(LedgerUnavailable);
    expect((await Promise.all([first, second])).map((r) => r.kind)).toEqual(["ok", "ok"]);
    expect((await ledger.append("s/a", any("w-4"))).kind).toBe("ok");
  });

  it("releases the lane slot and the bytes when an append fails", async () => {
    const store = memory({ partitions: 4 });
    let fail = true;
    const ledger = createLedger(
      scripted(
        {
          commit: async (...args) => {
            if (fail) throw new LedgerUnavailable("not sent");
            return store.commit(...args);
          },
        },
        store,
      ),
      { ...fast(), budget: { ...DEFAULT_BUDGET, laneDepth: 1, inFlightBytes: 1 } },
    );
    await expect(ledger.append("s/a", any("w-1"))).rejects.toBeInstanceOf(LedgerUnavailable);
    fail = false;
    expect((await ledger.append("s/a", any("w-2"))).kind).toBe("ok");
    expect((await ledger.append("s/b", any("w-3"))).kind).toBe("ok");
    expect((await ledger.health()).inFlightBytes).toBe(0);
  });

  it("holds in-flight bytes at the cap under load", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const store = memory({ partitions: 4 });
    const ledger = createLedger(
      scripted({ commit: async (...args) => (await gate, store.commit(...args)) }, store),
      { budget: { ...DEFAULT_BUDGET, inFlightBytes: 10 } },
    );
    const results = Array.from({ length: 50 }, (_, i) =>
      ledger.append(`s/${i}`, any(`w-${i}`, "abc")).then(
        (r) => r.kind,
        (e: Error) => (e as LedgerUnavailable).code,
      ),
    );
    expect((await ledger.health()).inFlightBytes).toBeLessThanOrEqual(10);
    release();
    const settled = await Promise.all(results);
    expect(settled.filter((k) => k === "ok")).toHaveLength(3);
    expect(settled.filter((k) => k === "unavailable")).toHaveLength(47);
  });

  it("starts the deadline at admission, not when the lane reaches the append", async () => {
    let t = 0;
    const store = memory({ partitions: 4 });
    let commits = 0;
    const ledger = createLedger(
      scripted(
        {
          // The first append takes 2.5 s; the second's first commit is refused, and had its
          // clock started at the lane it would retry and succeed.
          commit: async (...args) => {
            commits++;
            if (commits === 1) t += 2_500;
            if (commits === 2) return false;
            return store.commit(...args);
          },
        },
        store,
      ),
      { now: () => t, sleep: async () => {}, budget: { ...DEFAULT_BUDGET, deadlineMs: 2_000 } },
    );
    const first = ledger.append("s/a", any("w-1"));
    const second = ledger.append("s/a", any("w-2"));
    expect((await first).kind).toBe("ok");
    await expect(second).rejects.toBeInstanceOf(LedgerAmbiguous);
    expect(commits).toBe(2);
  });

  it("is refused as misuse before the store is touched", async () => {
    let touched = 0;
    const store = scripted({
      load: async () => (touched++, { epoch: 0, head: null, receipt: null }),
      commit: async () => (touched++, true),
      readPartition: async () => (
        touched++, { kind: "entries", entries: [], next: "x" as Cursor, caughtUp: true, lagMs: 0 }
      ),
    });
    const ledger = createLedger(store);
    await expect(ledger.append("s/a", any(""))).rejects.toBeInstanceOf(LedgerMisuse);
    await expect(ledger.append("s/a", any("$redact/0"))).rejects.toBeInstanceOf(LedgerMisuse);
    await expect(ledger.append("$s", any("w"))).rejects.toBeInstanceOf(LedgerMisuse);
    await expect(ledger.readAll(0, 42 as unknown as Cursor)).rejects.toBeInstanceOf(LedgerMisuse);
    expect(touched).toBe(0);
  });
});
