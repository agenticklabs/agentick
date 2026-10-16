import { describe, expect, it } from "vitest";

import { genesis } from "../../chain.js";
import { createLedger } from "../../engine.js";
import { memory } from "../../memory.js";
import { mulberry32 } from "../../testing/scheduler.js";
import type { Event } from "../events.js";
import { fold, snapshotMap, type Snapshot } from "../fold.js";
import { SNAPSHOT } from "../../contract.js";
import { load, SnapshotError, snapshotEntry, type LoadEvent } from "../load.js";
import { Order, orderState, type OrderState } from "./fixtures.js";

const ledger = () => createLedger(memory({ partitions: 1 }));

/** A seeded run of random order events, appended one per call. */
async function populate(l: ReturnType<typeof ledger>, stream: string, n: number, seed: number) {
  const random = mulberry32(seed);
  const proposals = [];
  for (let i = 0; i < n; i++) {
    const roll = random();
    const p =
      roll < 0.5
        ? Order.placed({ sku: `s${i}`, qty: Math.floor(random() * 5) })
        : roll < 0.8
          ? Order.paid({ amount: Math.floor(random() * 100) })
          : Order.shipped({ carrier: "ups" });
    proposals.push(p);
    const info = await l.info(stream);
    await l.append(stream, {
      expect: { next: info?.next ?? 0 },
      entries: [Order.encode(p)],
      writeId: `w${i}`,
    });
  }
  return proposals;
}

/** The fold applied by hand to the first `k` proposals, the way a fold is defined. */
const byHand = (proposals: readonly { type: string; data: unknown }[], k: number): OrderState =>
  proposals
    .slice(0, k)
    .reduce(
      (s, p, seq) =>
        orderState.apply(s, { ...p, seq, meta: null, redacted: false, unknown: false } as Event<
          typeof Order.defs
        >),
      orderState.init(),
    );

describe("streams: load", () => {
  it("folds a stream to its head, with the fence it was read under", async () => {
    await using l = ledger();
    const proposals = await populate(l, "order/1", 7, 1);
    const loaded = await load(l, orderState, "order/1");
    expect(loaded.state).toEqual(byHand(proposals, 7));
    const info = (await l.info("order/1"))!;
    expect(loaded).toMatchObject({
      next: 7,
      lastHash: info.lastHash,
      lowWater: 0,
      sealed: false,
      sinceAnchor: 7,
      landed: null,
    });
    const empty = await load(l, orderState, "order/none");
    expect(empty).toEqual({
      state: orderState.init(),
      next: 0,
      lastHash: genesis(),
      lowWater: 0,
      sealed: false,
      sinceAnchor: 0,
      landed: null,
    });
  });

  it("property: the fold from any snapshot equals the fold from scratch, at every position, over seeded runs", async () => {
    for (const seed of [2, 3, 4]) {
      await using l = ledger();
      const n = 12;
      const proposals = await populate(l, "order/p", n, seed);
      const page = await l.read("order/p", 0, 100);
      if (page.kind !== "entries") throw new Error(page.kind);
      for (let k = 0; k <= n; k++) {
        const until = await load(l, orderState, "order/p", { until: k });
        expect(until.state, `until ${k}`).toEqual(byHand(proposals, k));
        expect(until.next).toBe(k);
        const snapshots = snapshotMap<OrderState>();
        await snapshots.put({
          fold: orderState.name,
          version: orderState.version,
          stream: "order/p",
          upTo: k,
          hashAt: k === 0 ? genesis() : page.entries[k - 1]!.hash,
          state: byHand(proposals, k),
        });
        const seen: LoadEvent[] = [];
        const from = await load(l, orderState, "order/p", {
          snapshots,
          observe: (e) => void seen.push(e),
        });
        expect(from.state, `from snapshot ${k}`).toEqual(byHand(proposals, n));
        expect(seen).toEqual([
          { kind: "snapshotUsed", stream: "order/p", fold: "order-state@1", upTo: k },
        ]);
      }
    }
  });

  it("rejects a snapshot whose hash does not match the chain, and one from past the head, and still folds correctly", async () => {
    await using l = ledger();
    const proposals = await populate(l, "order/1", 5, 5);
    const bad: Snapshot<OrderState> = {
      fold: "order-state",
      version: 1,
      stream: "order/1",
      upTo: 3,
      hashAt: new Uint8Array(32).fill(7),
      state: { status: "shipped", lines: [], total: 999, seen: 0 },
    };
    const snapshots = snapshotMap<OrderState>();
    await snapshots.put(bad);
    const seen: LoadEvent[] = [];
    const loaded = await load(l, orderState, "order/1", {
      snapshots,
      observe: (e) => void seen.push(e),
    });
    expect(loaded.state).toEqual(byHand(proposals, 5));
    expect(seen).toEqual([
      {
        kind: "snapshotRejected",
        stream: "order/1",
        fold: "order-state@1",
        upTo: 3,
        reason: "hash",
      },
    ]);

    await snapshots.put({ ...bad, upTo: 9 });
    seen.length = 0;
    await load(l, orderState, "order/1", { snapshots, observe: (e) => void seen.push(e) });
    expect(seen[0]).toMatchObject({ kind: "snapshotRejected", reason: "ahead" });
  });

  it("seeds a fold from an in-stream snapshot at the anchor, and refuses a fold the snapshot did not carry", async () => {
    await using l = ledger();
    const proposals = await populate(l, "order/1", 4, 8);
    const at4 = byHand(proposals, 4);
    const info = (await l.info("order/1"))!;
    await l.append("order/1", {
      expect: { next: 4, lastHash: info.lastHash },
      entries: [
        snapshotEntry(Order.codec, "order/1", 4, new Map([[orderState.key, at4]])),
        Order.encode(Order.paid({ amount: 5 })),
      ],
      writeId: "snap",
      archivePrior: true,
    });
    const after = (await l.info("order/1"))!;
    expect(after.lowWater).toBe(4);
    const page = await l.read("order/1", 4, 1);
    if (page.kind !== "entries") throw new Error(page.kind);
    expect(page.entries[0]).toMatchObject({ type: SNAPSHOT, snapshot: true });

    const loaded = await load(l, orderState, "order/1");
    expect(loaded.state).toEqual(
      orderState.apply(at4, {
        type: "paid",
        data: { amount: 5 },
        seq: 5,
        meta: null,
        redacted: false,
        unknown: false,
      }),
    );
    expect(loaded).toMatchObject({ next: 6, lowWater: 4, sinceAnchor: 1 });

    const other = fold(Order, { name: "count", version: 1, init: () => 0, apply: (n) => n + 1 });
    await expect(load(l, other, "order/1")).rejects.toThrow(SnapshotError);
    await expect(load(l, other, "order/1")).rejects.toThrow(
      /count@1 was not in the in-stream snapshot/,
    );
  });

  it("validates a fold's name and version", () => {
    expect(() => fold(Order, { name: "a@b", version: 1, init: () => 0, apply: (n) => n })).toThrow(
      /no "@"/,
    );
    expect(() => fold(Order, { name: "a", version: 0, init: () => 0, apply: (n) => n })).toThrow(
      /positive integer/,
    );
    expect(fold(Order, { name: "a", version: 2, init: () => 0, apply: (n) => n }).key).toBe("a@2");
  });
});
