import { describe, expect, it } from "vitest";

import { createLedger } from "../../engine.js";
import { refuse } from "../decider.js";
import { model, use } from "../model.js";
import { schema, type Paid, type Placed, type Shipped } from "./fixtures.js";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

interface OrderState {
  status: "new" | "paid" | "shipped";
  lines: Placed[];
  total: number;
}

const Order = model<OrderState>()("order", {
  events: {
    placed: {
      v: 1,
      schema: schema((v): v is Placed => isRecord(v) && typeof v.sku === "string", "Placed"),
    },
    paid: {
      v: 1,
      schema: schema((v): v is Paid => isRecord(v) && typeof v.amount === "number", "Paid"),
    },
    shipped: {
      v: 1,
      schema: schema((v): v is Shipped => isRecord(v) && typeof v.carrier === "string", "Shipped"),
    },
  },
  state: () => ({ status: "new", lines: [], total: 0 }),
  apply: {
    placed: (s, e) => ({ ...s, lines: [...s.lines, e.data] }),
    paid: (s, e) => ({ ...s, status: "paid", total: s.total + e.data.amount }),
    shipped: (s) => ({ ...s, status: "shipped" }),
  },
  commands: {
    place: (s, cmd: Placed) =>
      s.status === "new" ? [{ type: "placed", data: cmd }] : refuse("closed"),
    pay: (s, cmd: { amount: number }) =>
      s.status === "new"
        ? [{ type: "paid", data: { amount: cmd.amount } }]
        : refuse("already paid"),
    ship: (s, cmd: { carrier: string }) =>
      s.status === "paid"
        ? [{ type: "shipped", data: cmd }]
        : refuse(`cannot ship while ${s.status}`),
  },
});

describe("streams: model, the one-declaration rung", () => {
  it("runs commands by id, loads state, projects, and exposes its pieces", async () => {
    await using ledger = createLedger();
    const orders = use(ledger, Order);
    expect((await orders.run("o-17", "place", { sku: "a", qty: 2 }, { writeId: "p1" })).kind).toBe(
      "ok",
    );
    const paid = await orders.run("o-17", "pay", { amount: 120 }, { writeId: "p2" });
    expect(paid).toMatchObject({ kind: "ok", state: { status: "paid", total: 120 } });
    expect(await orders.run("o-17", "pay", { amount: 1 }, { writeId: "p3" })).toMatchObject({
      kind: "refused",
      reason: "already paid",
    });
    expect((await orders.load("o-17")).state.lines).toEqual([{ sku: "a", qty: 2 }]);
    expect(Order.stream("o-17")).toBe("order/o-17");
    expect(Order.fold.key).toBe("order@1");
    expect(Order.events.typeOf("paid")).toBe("paid.v1");
    expect(Order.paid({ amount: 1 })).toEqual({ type: "paid", data: { amount: 1 } });
    expect(orders.bound.decider).toBe(Order.decider);

    const states = [];
    for await (const p of orders.project()) {
      states.push(p.kind === "state" ? [p.stream, p.state.status] : p.kind);
      if (states.length === 2) break;
    }
    expect(states).toEqual([
      ["order/o-17", "paid"],
      ["order/o-17", "paid"],
    ]);
  });

  it("leaves the state unchanged on redacted and unknown events unless the model says otherwise", async () => {
    await using ledger = createLedger();
    const orders = use(ledger, Order);
    await orders.run("o-1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    await orders.run("o-1", "pay", { amount: 5 }, { writeId: "b" });
    await ledger.redact("order/o-1", 0);
    const loaded = await orders.load("o-1");
    expect(loaded.state).toEqual({ status: "paid", lines: [], total: 5 });

    const Counting = model("counting", {
      events: Order.events.defs,
      state: () => ({ redacted: 0, unknown: 0 }),
      apply: {
        placed: (s) => s,
        paid: (s) => s,
        shipped: (s) => s,
        redacted: (s) => ({ ...s, redacted: s.redacted + 1 }),
        unknown: (s) => ({ ...s, unknown: s.unknown + 1 }),
      },
      commands: {},
    });
    const counts = use(ledger, Counting);
    await ledger.append("counting/1", {
      expect: { next: 0 },
      entries: [
        Counting.events.encode(Counting.paid({ amount: 1 })),
        { type: "x.v1", data: new Uint8Array() },
      ],
      writeId: "w",
    });
    await ledger.redact("counting/1", 0);
    expect((await counts.load("1")).state).toEqual({ redacted: 1, unknown: 1 });
  });

  it("refuses a model name with a slash", () => {
    expect(() => model("a/b", { events: {}, state: () => 0, apply: {}, commands: {} })).toThrow(
      /no "\/"/,
    );
  });
});
