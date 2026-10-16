import { describe, expect, it } from "vitest";

import { LedgerMisuse } from "../../contract.js";
import { createLedger } from "../../engine.js";
import { memory } from "../../memory.js";
import { bind } from "../bind.js";
import { checkpoints } from "../checkpoint.js";
import { follow } from "../read.js";
import { Order, order } from "./fixtures.js";

describe("streams: checkpoints made rather than saved", () => {
  it("now is after everything sequenced so far: a reader from it sees only what lands later", async () => {
    await using ledger = createLedger(memory({ partitions: 3 }));
    const orders = bind(ledger, order);
    await orders.run("order/1", "place", { sku: "old", qty: 1 }, { writeId: "a" });
    await orders.run("order/2", "place", { sku: "old", qty: 1 }, { writeId: "b" });
    const now = await checkpoints.now(ledger);
    expect(Object.keys(now).map(Number).sort()).toEqual([0, 1, 2]);
    await orders.run("order/3", "place", { sku: "new", qty: 1 }, { writeId: "c" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const seen = [];
    for await (const item of follow(ledger, Order, { from: now, signal: controller.signal }))
      seen.push(item);
    expect(seen.map((i) => (i.kind === "event" ? i.stream : i.kind))).toEqual(["order/3"]);
  });

  it("end of an empty partition is where a null cursor starts; start is every partition's oldest; merge takes the last given", async () => {
    await using ledger = createLedger(memory({ partitions: 2 }));
    const empty = await ledger.readAll(0, null, { limit: 1 });
    expect(await ledger.end(0)).toBe(empty.kind === "entries" ? empty.next : empty.from);
    expect(checkpoints.start()).toEqual({});
    const a = await checkpoints.now(ledger, { partition: 0 });
    const b = await checkpoints.now(ledger, { partition: 1 });
    expect(Object.keys(checkpoints.merge(a, b)).sort()).toEqual(["0", "1"]);
    expect(checkpoints.merge({ 0: "x" as never }, a)[0]).toBe(a[0]);
    await expect(ledger.end(7)).rejects.toBeInstanceOf(LedgerMisuse);
  });
});
