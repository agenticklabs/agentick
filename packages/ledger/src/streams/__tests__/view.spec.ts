import { describe, expect, it } from "vitest";

import { createLedger } from "../../engine.js";
import { memory } from "../../memory.js";
import { bind } from "../bind.js";
import { decider } from "../decider.js";
import { assertScope, events } from "../events.js";
import { fold } from "../fold.js";
import { model, use } from "../model.js";
import { follow } from "../read.js";
import { commonPrefix, view, type SourceEvents } from "../view.js";
import { Order, order, schema, type Placed } from "./fixtures.js";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const Invoice = events("invoice/*", {
  issued: {
    v: 1,
    schema: schema(
      (v): v is { total: number; at: number } =>
        isRecord(v) && typeof v.total === "number" && typeof v.at === "number",
      "Issued",
    ),
  },
});
const invoiceCount = fold(Invoice, { name: "i", version: 1, init: () => 0, apply: (n) => n });
const invoicing = decider(invoiceCount, {
  issue: (_n: number, cmd: { total: number; at: number }) => [{ type: "issued", data: cmd }],
});

const take = async <T>(iterable: AsyncIterable<T>, n: number): Promise<T[]> => {
  const out: T[] = [];
  for await (const item of iterable) {
    out.push(item);
    if (out.length === n) break;
  }
  return out;
};

describe("streams: scopes", () => {
  it("a scoped type matches its streams and nothing else, and a scope is a clean path prefix", () => {
    const acme = Order.in("acme");
    expect(acme.pattern).toBe("acme/order/*");
    expect(acme.prefix).toBe("acme/order/");
    expect(acme.matches("acme/order/1")).toBe(true);
    expect(acme.matches("order/1")).toBe(false);
    expect(acme.matches("globex/order/1")).toBe(false);
    expect(acme.typeOf("paid")).toBe("paid.v1");
    expect(acme.in("eu").pattern).toBe("eu/acme/order/*");
    for (const bad of ["", "$x", "acme/", "/acme"]) expect(() => assertScope(bad)).toThrow(/scope/);
    expect(() => events("$x/*", {})).toThrow(/stream pattern/);
  });

  it("a repository under a scope names its streams under it, and its readers see only that tenant", async () => {
    interface S {
      lines: Placed[];
    }
    const Orders = model<S>()("order", {
      events: { placed: { v: 1, schema: schema((v): v is Placed => isRecord(v), "Placed") } },
      state: () => ({ lines: [] }),
      apply: { placed: (s, e) => ({ lines: [...s.lines, e.data] }) },
      commands: { place: (_s, cmd: Placed) => [{ type: "placed", data: cmd }] },
    });
    await using ledger = createLedger(memory({ partitions: 4 }));
    const acme = use(ledger, Orders, { scope: "acme" });
    const globex = use(ledger, Orders, { scope: "globex" });
    await acme.run("1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    await globex.run("1", "place", { sku: "g", qty: 1 }, { writeId: "g" });
    await acme.run("2", "place", { sku: "b", qty: 1 }, { writeId: "b" });
    expect(Orders.stream("1", "acme")).toBe("acme/order/1");
    expect((await ledger.info("acme/order/1"))?.next).toBe(1);
    expect((await acme.load("2")).state.lines).toEqual([{ sku: "b", qty: 1 }]);

    const seen = await take(acme.follow(), 2);
    expect(seen.map((i) => (i.kind === "event" ? i.stream : i.kind)).sort()).toEqual([
      "acme/order/1",
      "acme/order/2",
    ]);
    const projected = await take(acme.project(), 2);
    expect(projected.every((p) => p.kind === "state" && p.stream.startsWith("acme/"))).toBe(true);
    const none = new AbortController();
    setTimeout(() => none.abort(), 20);
    const unscoped = [];
    for await (const i of follow(ledger, Orders.events, { signal: none.signal })) unscoped.push(i);
    expect(unscoped).toEqual([]);
  });
});

describe("streams: views", () => {
  it("merges several sources, filters, maps, and tells the sources apart", async () => {
    await using ledger = createLedger(memory({ partitions: 2 }));
    const orders = bind(ledger, order);
    const inv = bind(ledger, invoicing);
    await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    await inv.run("invoice/1", "issue", { total: 5, at: 1 }, { writeId: "i1" });
    await orders.run("order/1", "pay", { amount: 5 }, { writeId: "b" });
    await ledger.append("other/1", {
      expect: { next: 0 },
      entries: [{ type: "x.v1", data: new Uint8Array() }],
      writeId: "x",
    });

    const money = view({
      sources: [Order, Invoice] as const,
      where: (e) => e.event.type !== "placed",
      map: (e) => (e.source === Invoice ? `invoice ${e.stream}` : `order ${e.event.type}`),
    });
    const items = await take(money.follow(ledger), 2);
    expect(items.map((i) => (i.kind === "event" ? i.item : i.kind)).sort()).toEqual([
      "invoice invoice/1",
      "order paid",
    ]);
    expect(items.every((i) => i.kind === "event" && i.entry.type !== "placed.v1")).toBe(true);
  });

  it("orders a flush by the key, and resumes from a flush's checkpoint", async () => {
    await using ledger = createLedger(memory({ partitions: 3 }));
    const inv = bind(ledger, invoicing);
    const ats = [30, 10, 20, 50, 40];
    for (const [i, at] of ats.entries())
      await inv.run(`invoice/${i}`, "issue", { total: i, at }, { writeId: `w${i}` });

    const byTime = view({
      sources: [Invoice] as const,
      orderBy: (e) =>
        e.event.type === "issued" && !e.event.unknown && !e.event.redacted ? e.event.data.at : 0,
      map: (e) =>
        e.event.type === "issued" && !e.event.unknown && !e.event.redacted ? e.event.data.at : -1,
    });
    const first = await take(byTime.follow(ledger), 5);
    expect(first.map((i) => (i.kind === "event" ? i.item : i.kind))).toEqual([10, 20, 30, 40, 50]);
    expect(first.slice(0, 4).every((i) => i.kind === "event" && i.checkpoint === null)).toBe(true);
    const checkpoint = first[4]!.kind === "event" ? first[4]!.checkpoint : null;
    expect(checkpoint).not.toBeNull();

    await inv.run("invoice/9", "issue", { total: 9, at: 5 }, { writeId: "w9" });
    const later = await take(byTime.follow(ledger, { from: checkpoint }), 1);
    expect(later.map((i) => (i.kind === "event" ? i.item : i.kind))).toEqual([5]);
  });

  it("a view under a scope reads one tenant's sources, pushed down as their common prefix", async () => {
    await using ledger = createLedger(memory({ partitions: 2 }));
    const acme = bind(ledger, order, { scope: "acme" });
    const globex = bind(ledger, order, { scope: "globex" });
    await acme.run("acme/order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    await globex.run("globex/order/1", "place", { sku: "g", qty: 1 }, { writeId: "g" });
    const v = view({ sources: [Order, Invoice] as const }).in("acme");
    expect(commonPrefix(v.spec.sources.map((s) => s.prefix ?? s.pattern))).toBe("acme/");
    const items = await take(v.follow(ledger), 1);
    expect(items[0]).toMatchObject({ kind: "event", stream: "acme/order/1" });
    const alsoScoped = await take(
      view({ sources: [Order] as const }).follow(ledger, { scope: "globex" }),
      1,
    );
    expect(alsoScoped[0]).toMatchObject({ kind: "event", stream: "globex/order/1" });
    expect(commonPrefix(["order/", "invoice/"])).toBe("");
    expect(commonPrefix(["acme/order/", "acme/invoice/"])).toBe("acme/");
    expect(commonPrefix(["acme/order/", "acme/orders/"])).toBe("acme/");
    expect(() => view({ sources: [] as const })).toThrow(/at least one source/);
  });

  it("the ledger's own entries and other types never reach a view", async () => {
    await using ledger = createLedger(memory({ partitions: 1 }));
    const orders = bind(ledger, order);
    await orders.run("order/1", "pay", { amount: 1 }, { writeId: "p", seal: true });
    const all = view({ sources: [Order] as const });
    const items = await take(all.follow(ledger), 1);
    const types: string[] = [];
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    for await (const i of all.follow(ledger, { signal: controller.signal }))
      types.push(i.kind === "event" ? i.entry.type : i.kind);
    expect(items).toHaveLength(1);
    expect(types).toEqual(["paid.v1"]);
    const typed: SourceEvents<readonly [typeof Order]> | undefined =
      items[0]?.kind === "event"
        ? (items[0].item as SourceEvents<readonly [typeof Order]>)
        : undefined;
    expect(typed?.source).toBe(Order);
  });
});
