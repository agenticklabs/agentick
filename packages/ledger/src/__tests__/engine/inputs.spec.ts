import { describe, expect, it } from "vitest";

import { LedgerCorrupt, LedgerIncompatible } from "../../contract.js";
import { createLedger } from "../../engine.js";
import { memory } from "../../memory.js";
import type { LedgerStore, Loaded } from "../../store.js";
import { any, encode, event, scripted } from "./fixtures.js";

describe("engine: store answers are inputs too", () => {
  const receiptOf =
    (store: LedgerStore, writeId: string) =>
    async (...args: Parameters<LedgerStore["load"]>) => {
      const loaded = await store.load(...args);
      return { ...loaded, receipt: { ...(await store.load("s/a", writeId)).receipt! } };
    };

  it.each<[string, (loaded: Loaded) => Loaded]>([
    [
      "a receipt ending at the head",
      (l) => ({ ...l, receipt: { ...l.receipt!, last: l.head!.next } }),
    ],
    [
      "a receipt for another writeId",
      (l) => ({ ...l, receipt: { ...l.receipt!, writeId: "other" } }),
    ],
    [
      "a receipt with a short hash",
      (l) => ({ ...l, receipt: { ...l.receipt!, digest: new Uint8Array(31) } }),
    ],
    [
      "a head with a short hash",
      (l) => ({ ...l, head: { ...l.head!, lastHash: new Uint8Array(31) } }),
    ],
    [
      "a head archived past its end",
      (l) => ({ ...l, head: { ...l.head!, lowWater: l.head!.next + 1 } }),
    ],
    ["a negative epoch", (l) => ({ ...l, epoch: -1 })],
  ])("refuses %s as corrupt", async (_, twist) => {
    const store = memory({ partitions: 4 });
    await createLedger(store).append("s/a", any("w"));
    const ledger = createLedger(
      scripted({ load: async (...args) => twist(await receiptOf(store, "w")(...args)) }, store),
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toBeInstanceOf(LedgerCorrupt);
  });

  it("refuses a head in a format it does not read as incompatible, on any read", async () => {
    const store = memory({ partitions: 4 });
    await createLedger(store).append("s/a", any("w"));
    const ledger = createLedger(
      scripted(
        {
          load: async (...args) =>
            ((l) => ({ ...l, head: { ...l.head!, format: 2 } }))(await store.load(...args)),
        },
        store,
      ),
    );
    await expect(ledger.info("s/a")).rejects.toBeInstanceOf(LedgerIncompatible);
    await expect(ledger.append("s/a", any("w2"))).rejects.toBeInstanceOf(LedgerIncompatible);
  });

  it("refuses a slice whose data does not match its hash, or whose chain is broken", async () => {
    const store = memory({ partitions: 4 });
    await createLedger(store).append("s/a", {
      expect: "any",
      entries: [event("a"), event("b")],
      writeId: "w",
    });
    const flipped = createLedger(
      scripted(
        {
          readStream: async (...args) => {
            const slice = await store.readStream(...args);
            const [first, ...rest] = slice.entries;
            return { ...slice, entries: [{ ...first!, data: encode("x") }, ...rest] };
          },
        },
        store,
      ),
    );
    await expect(flipped.read("s/a", 0)).rejects.toMatchObject({ code: "corrupt" });
    const rechained = createLedger(
      scripted(
        {
          readStream: async (...args) => {
            const slice = await store.readStream(...args);
            return {
              ...slice,
              entries: slice.entries.map((e, i) =>
                i === 1 ? { ...e, hash: new Uint8Array(32) } : e,
              ),
            };
          },
        },
        store,
      ),
    );
    await expect(rechained.read("s/a", 0)).rejects.toMatchObject({ code: "corrupt" });
    expect((await createLedger(store).read("s/a", 1)).kind).toBe("entries");
  });

  it("refuses a feed page whose data does not match its hash", async () => {
    const store = memory({ partitions: 1 });
    await createLedger(store).append("s/a", any("w", "original"));
    const flipped = createLedger(
      scripted(
        {
          readPartition: async (...args) => {
            const page = await store.readPartition(...args);
            if (page.kind !== "entries") return page;
            return {
              ...page,
              entries: page.entries.map((e) => ({ ...e, data: encode("x") })),
            };
          },
        },
        store,
      ),
    );
    await expect(flipped.readAll(0, null)).rejects.toMatchObject({
      code: "corrupt",
      stream: "s/a",
      partition: 0,
    });
    expect((await createLedger(store).readAll(0, null)).kind).toBe("entries");
  });

  it("refuses a slice that contradicts the read", async () => {
    const store = memory({ partitions: 4 });
    const ledger = createLedger(
      scripted(
        {
          readStream: async (...args) => {
            const slice = await store.readStream(...args);
            return {
              ...slice,
              entries: slice.entries.map((entry) => ({ ...entry, seq: entry.seq + 1 })),
            };
          },
        },
        store,
      ),
    );
    await ledger.append("s/a", any("w"));
    await expect(ledger.read("s/a", 0)).rejects.toBeInstanceOf(LedgerCorrupt);
  });

  it("hands out copies of the head and the anchor, whatever the store does", async () => {
    const store = memory({ partitions: 4 });
    const ledger = createLedger(store);
    await ledger.append("s/a", any("w"));
    const shared = (await store.load("s/a")).head!;
    const aliasing = createLedger(
      scripted({ load: async () => ({ epoch: 0, head: shared, receipt: null }) }, store),
    );
    (await aliasing.info("s/a"))!.lastHash.fill(0);
    expect((await aliasing.info("s/a"))!.lastHash).toEqual(shared.lastHash);
    expect(shared.lastHash).not.toEqual(new Uint8Array(32));
    await ledger.append("s/a", {
      expect: { next: 1 },
      entries: [event("snap", "t.snap")],
      writeId: "s",
      archivePrior: true,
    });
    const archived = await ledger.read("s/a", 0);
    if (archived.kind !== "archived") throw new Error("expected archived");
    archived.anchor.fill(0);
    expect((await store.load("s/a")).head!.anchor).not.toEqual(new Uint8Array(32));
  });
});
