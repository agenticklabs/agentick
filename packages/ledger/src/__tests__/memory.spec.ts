import { describe, expect, it } from "vitest";

import { LedgerCursorStale, type Cursor } from "../contract.js";
import { createLedger } from "../engine.js";
import { memory } from "../memory.js";
import { compareStreamNames } from "../names.js";
import type { LedgerStore } from "../store.js";
import {
  runLaggingConformance,
  runLedgerSimulation,
  runLedgerStoreConformance,
  simulate,
} from "../testing/index.js";

const encode = (text: string) => new TextEncoder().encode(text);
const event = (text: string, type = "test.event") => ({ type, data: encode(text) });
const seeds = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

runLedgerStoreConformance("memory", (options) => memory(options));

runLedgerStoreConformance("memory, polled", (options): LedgerStore => {
  const { wait: _, ...store } = memory(options);
  return store;
});

runLaggingConformance("memory", (options) => memory(options));

runLedgerSimulation("memory", (options) => memory(options), seeds(12));
runLedgerSimulation("memory", (options) => memory(options), seeds(6), {
  faults: 0.3,
  reach: false,
});
runLedgerSimulation("memory", (options) => memory(options), seeds(4), {
  retention: 4_000,
  failover: false,
  reach: false,
});

describe("memory: the simulation's oracle", () => {
  it("rejects a store that serves stale loads", async () => {
    const results = await Promise.allSettled(
      seeds(6).map((seed) =>
        simulate((o) => memory(o), seed, { staleLoads: 0.3, failover: false }),
      ),
    );
    expect(results.some((r) => r.status === "rejected")).toBe(true);
  });

  it("rejects a replica that is always one commit behind the checkpoint it claims", async () => {
    const results = await Promise.allSettled(
      seeds(8).map((seed) =>
        simulate(
          (o) => {
            const store = memory(o);
            const commit = store.commit.bind(store);
            return Object.assign(store, {
              checkpoint() {},
              commit: (...args: Parameters<typeof commit>) => (store.checkpoint(), commit(...args)),
            });
          },
          seed,
          { faults: 0.3 },
        ),
      ),
    );
    expect(results.some((r) => r.status === "rejected")).toBe(true);
  });
});

describe("memory: cursors", () => {
  it("refuses a cursor past the end of the feed and one of another store", async () => {
    const store = memory({ partitions: 1, storeId: "A" });
    const ledger = createLedger(store);
    await ledger.append("s/a", { expect: "any", entries: [event("a")], writeId: "w" });
    for (const cursor of ["1:A:0:0:5", "1:B:0:0:0"]) {
      await expect(ledger.readAll(0, cursor as Cursor), cursor).rejects.toMatchObject({
        code: "invalid-cursor",
      });
    }
  });

  it("treats a cursor of an older layout, or of an epoch not yet reached, as stale from the oldest retained", async () => {
    const ledger = createLedger(memory({ partitions: 1, storeId: "A" }));
    await ledger.append("s/a", { expect: "any", entries: [event("a")], writeId: "w" });
    for (const cursor of ["0:A:0:0:0", "1:A:0:3:0"]) {
      const stale = await ledger.readAll(0, cursor as Cursor).catch((e: unknown) => e);
      expect(stale, cursor).toBeInstanceOf(LedgerCursorStale);
      const resumed = await ledger.readAll(0, (stale as LedgerCursorStale).resumeFrom);
      expect(resumed.kind === "entries" && resumed.entries.map((e) => e.writeId)).toEqual(["w"]);
    }
  });

  it("fences one partition and leaves the others' epochs alone", async () => {
    const store = memory({ partitions: 2 });
    expect(await store.fence(1)).toBe(1);
    expect(store.epoch).toEqual([0, 1]);
    const ledger = createLedger(store);
    expect(
      (await ledger.append("s/a", { expect: "any", entries: [event("a")], writeId: "w" })).kind,
    ).toBe("ok");
  });
});

describe("stream names: code-point order", () => {
  it("orders astral characters after the BMP, where UTF-16 code units would not", () => {
    const names = ["s/\u{1F600}", "s/ﬁ", "s/é", "s/a", "s/", "t"];
    const sorted = [...names].sort(compareStreamNames);
    expect(sorted).toEqual(["s/", "s/a", "s/é", "s/ﬁ", "s/\u{1F600}", "t"]);
    expect([...names].sort()).not.toEqual(sorted);
    expect(compareStreamNames("a", "a")).toBe(0);
    expect(compareStreamNames("a", "ab")).toBeLessThan(0);
    const bytes = (s: string) => Buffer.from(s, "utf8");
    for (const a of names)
      for (const b of names)
        expect(Math.sign(compareStreamNames(a, b)), `${a} vs ${b}`).toBe(
          Math.sign(Buffer.compare(bytes(a), bytes(b))),
        );
  });
});
