import { describe, expect, it } from "vitest";

import { createLedger } from "../../engine.js";
import { memory } from "../../memory.js";
import { bind } from "../bind.js";
import { feedReadable, follow, project, tail, type Checkpoint } from "../read.js";
import { Order, encode, order, orderState } from "./fixtures.js";

const take = async <T>(iterable: AsyncIterable<T>, n: number): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of iterable) {
    out.push(item);
    if (out.length === n) break;
  }
  return out;
};

describe("streams: readers", () => {
  it("follow yields this type's events across streams and partitions with a page-final checkpoint, resumes from it, and ends on abort", async () => {
    await using ledger = createLedger(memory({ partitions: 4 }));
    const orders = bind(ledger, order);
    await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    await ledger.append("invoice/1", {
      expect: { next: 0 },
      entries: [{ type: "issued.v1", data: encode("{}") }],
      writeId: "i",
    });
    await orders.run("order/2", "pay", { amount: 2 }, { writeId: "b" });

    const first = await take(follow(ledger, Order), 2);
    expect(
      first.map((i) => (i.kind === "event" ? [i.stream, i.event.type] : i.kind)).sort(),
    ).toEqual([
      ["order/1", "placed"],
      ["order/2", "paid"],
    ]);
    const checkpoints = first.map((i) => (i.kind === "event" ? i.checkpoint : null));
    expect(checkpoints.every((c) => c !== null)).toBe(true);
    const from = checkpoints[1]!;

    const controller = new AbortController();
    const later = take(follow(ledger, Order, { from, signal: controller.signal }), 2);
    await orders.run("order/1", "pay", { amount: 1 }, { writeId: "c" });
    setTimeout(() => controller.abort(), 20);
    const got = await later;
    expect(got.map((i) => (i.kind === "event" ? i.event.type : i.kind))).toEqual(["paid"]);
  });

  it("follow yields a trimmed mark when the cursor is older than retention, then continues", async () => {
    let now = 0;
    await using ledger = createLedger(memory({ partitions: 1, retention: 3_000, now: () => now }));
    const orders = bind(ledger, order);
    const empty = await ledger.readAll(0, null, { limit: 1 });
    const start: Checkpoint = { 0: empty.kind === "entries" ? empty.next : empty.from };
    await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    now = 10_000;
    await orders.run("order/1", "pay", { amount: 1 }, { writeId: "b" });
    const items = await take(follow(ledger, Order, { from: start }), 2);
    expect(items[0]).toMatchObject({ kind: "trimmed", partition: 0 });
    expect(items[1]).toMatchObject({ kind: "event", event: { type: "paid" } });
  });

  it("project yields each stream's state as it changes, loading a stream's past on first sight, and resumes from a page's checkpoint", async () => {
    await using ledger = createLedger(memory({ partitions: 1 }));
    const orders = bind(ledger, order);
    await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    await orders.run("order/1", "pay", { amount: 7 }, { writeId: "b" });
    await orders.run("order/2", "pay", { amount: 3 }, { writeId: "c" });

    const all = await take(project(ledger, orderState), 3);
    expect(
      all.map((p) =>
        p.kind === "state"
          ? [p.stream, p.state.status, p.state.total, p.checkpoint !== null]
          : p.kind,
      ),
    ).toEqual([
      ["order/1", "new", 0, false],
      ["order/1", "paid", 7, false],
      ["order/2", "paid", 3, true],
    ]);
    const from = all[2]!.kind === "state" ? all[2]!.checkpoint : null;
    await orders.run("order/2", "ship", { carrier: "ups" }, { writeId: "d" });
    const resumed = await take(project(ledger, orderState, { from }), 1);
    expect(
      resumed.map((p) => (p.kind === "state" ? [p.stream, p.state.status, p.state.seen] : p.kind)),
    ).toEqual([["order/2", "shipped", 2]]);
  });

  it("tail reads one stream to its head, marking where it was archived", async () => {
    await using ledger = createLedger();
    const orders = bind(ledger, order);
    await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    await orders.run("order/1", "pay", { amount: 1 }, { writeId: "b" });
    const items = [];
    for await (const item of tail(ledger, Order, "order/1"))
      items.push(item.kind === "event" ? item.event.type : item.kind);
    expect(items).toEqual(["placed", "paid"]);
  });

  it("feedReadable is the feed as a WHATWG stream with page-final checkpoints, closing on abort", async () => {
    await using ledger = createLedger(memory({ partitions: 1 }));
    const orders = bind(ledger, order);
    await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    await orders.run("order/1", "pay", { amount: 1 }, { writeId: "b" });
    const controller = new AbortController();
    const reader = feedReadable(ledger, { signal: controller.signal }).getReader();
    const a = await reader.read();
    const b = await reader.read();
    expect([a.value, b.value].map((v) => v && "entry" in v && v.entry.type)).toEqual([
      "placed.v1",
      "paid.v1",
    ]);
    expect(a.value && "checkpoint" in a.value ? a.value.checkpoint : "?").toBeNull();
    expect(
      b.value && "checkpoint" in b.value ? Object.keys(b.value.checkpoint ?? {}) : "?",
    ).toEqual(["0"]);
    setTimeout(() => controller.abort(), 20);
    expect((await reader.read()).done).toBe(true);
  });
});
