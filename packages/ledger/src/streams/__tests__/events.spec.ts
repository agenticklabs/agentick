import { describe, expect, it } from "vitest";

import { createLedger } from "../../engine.js";
import { memory } from "../../memory.js";
import { DecodeError, events, json } from "../events.js";
import { Order, encode, schema } from "./fixtures.js";

const ledger = () => createLedger(memory({ partitions: 1 }));

describe("streams: events", () => {
  it("encodes a proposal as `name.vN` with the codec's bytes, and constructs proposals by name", () => {
    const proposal = Order.paid({ amount: 12 }, encode("by:a"));
    expect(proposal).toEqual({ type: "paid", data: { amount: 12 }, meta: encode("by:a") });
    const proposed = Order.encode(proposal);
    expect(proposed.type).toBe("paid.v1");
    expect(json.decode(proposed.data)).toEqual({ amount: 12 });
    expect(proposed.meta).toEqual(encode("by:a"));
    expect(Order.typeOf("shipped")).toBe("shipped.v1");
  });

  it("decodes what it encoded, with the entry's seq and meta", async () => {
    await using l = ledger();
    await l.append("order/1", {
      expect: { next: 0 },
      entries: [Order.encode(Order.placed({ sku: "a", qty: 2 }, encode("m")))],
      writeId: "w1",
    });
    const page = await l.read("order/1", 0);
    if (page.kind !== "entries") throw new Error(page.kind);
    expect(Order.decode(page.entries[0]!)).toEqual({
      type: "placed",
      data: { sku: "a", qty: 2 },
      seq: 0,
      meta: encode("m"),
      redacted: false,
      unknown: false,
    });
  });

  it("decodes a redacted entry as its type with null data, and the ledger's own entries as unknown", async () => {
    await using l = ledger();
    await l.append("order/1", {
      expect: { next: 0 },
      entries: [Order.encode(Order.paid({ amount: 1 }))],
      writeId: "w1",
      seal: true,
    });
    await l.redact("order/1", 0);
    const page = await l.read("order/1", 0);
    if (page.kind !== "entries") throw new Error(page.kind);
    const [paid, seal, audit] = page.entries.map((e) => Order.decode(e));
    expect(paid).toMatchObject({ type: "paid", data: null, redacted: true, unknown: false });
    expect(seal).toMatchObject({ type: "$seal", data: null, unknown: true });
    expect(audit).toMatchObject({ type: "$redact", unknown: true, redacted: false });
  });

  it("decodes a type it does not know, or a newer version, as unknown and never throws", async () => {
    await using l = ledger();
    await l.append("order/1", {
      expect: { next: 0 },
      entries: [
        { type: "refunded.v1", data: encode("{}") },
        { type: "paid.v9", data: encode('{"amount":1}') },
        { type: "no-version", data: encode("x") },
      ],
      writeId: "w1",
    });
    const page = await l.read("order/1", 0);
    if (page.kind !== "entries") throw new Error(page.kind);
    expect(page.entries.map((e) => Order.decode(e).unknown)).toEqual([true, true, true]);
    expect(Order.decode(page.entries[1]!).type).toBe("paid.v9");
  });

  it("upcasts an older version through each step, so a fold sees the current shape", async () => {
    const Line = events("line/*", {
      added: {
        v: 3,
        schema: schema(
          (v): v is { sku: string; qty: number; unit: string } =>
            typeof v === "object" && v !== null && "unit" in v,
          "v3",
        ),
        upcast: {
          1: (old) => ({ ...(old as object), qty: 1 }),
          2: (old) => ({ ...(old as object), unit: "each" }),
        },
      },
    });
    await using l = ledger();
    await l.append("line/1", {
      expect: { next: 0 },
      entries: [
        { type: "added.v1", data: encode('{"sku":"a"}') },
        { type: "added.v2", data: encode('{"sku":"b","qty":4}') },
        Line.encode(Line.added({ sku: "c", qty: 1, unit: "box" })),
      ],
      writeId: "w1",
    });
    const page = await l.read("line/1", 0);
    if (page.kind !== "entries") throw new Error(page.kind);
    expect(page.entries.map((e) => Line.decode(e).data)).toEqual([
      { sku: "a", qty: 1, unit: "each" },
      { sku: "b", qty: 4, unit: "each" },
      { sku: "c", qty: 1, unit: "box" },
    ]);
  });

  it("throws DecodeError, naming stream and position, for a known type whose data fails its schema or lacks an upcaster", async () => {
    await using l = ledger();
    const Two = events("order/*", { paid: { v: 2, schema: Order.defs.paid.schema } });
    await l.append("order/1", {
      expect: { next: 0 },
      entries: [
        { type: "paid.v2", data: encode('{"amount":"twelve"}') },
        { type: "paid.v1", data: encode('{"amount":1}') },
        { type: "paid.v0", data: encode("{}") },
      ],
      writeId: "w1",
    });
    const page = await l.read("order/1", 0);
    if (page.kind !== "entries") throw new Error(page.kind);
    expect(() => Two.decode(page.entries[0]!)).toThrow(DecodeError);
    expect(() => Two.decode(page.entries[0]!)).toThrow(/order\/1#0 \(paid\.v2\)/);
    expect(() => Two.decode(page.entries[1]!)).toThrow(/no upcaster from v1/);
    expect(Two.decode(page.entries[2]!).unknown).toBe(true);
  });

  it("matches its streams: a category pattern by prefix, a single name exactly", () => {
    expect(Order.matches("order/17")).toBe(true);
    expect(Order.matches("orders/17")).toBe(false);
    expect(Order.prefix).toBe("order/");
    const Single = events("config", {
      set: { v: 1, schema: schema((v): v is string => typeof v === "string", "s") },
    });
    expect(Single.matches("config")).toBe(true);
    expect(Single.matches("config/1")).toBe(false);
    expect(Single.prefix).toBeUndefined();
  });

  it("refuses event names that collide with the type's own members, use the reserved prefix, or contain a dot", () => {
    const s = schema((v): v is string => typeof v === "string", "s");
    expect(() => events("x/*", { encode: { v: 1, schema: s } })).toThrow(/reserved/);
    expect(() => events("x/*", { $mine: { v: 1, schema: s } })).toThrow(/no "\$" prefix/);
    expect(() => events("x/*", { "a.b": { v: 1, schema: s } })).toThrow(/no "\."/);
  });
});
