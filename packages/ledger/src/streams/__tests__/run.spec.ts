import { describe, expect, it } from "vitest";

import { createLedger } from "../../engine.js";
import { memory } from "../../memory.js";
import { scripted } from "../../__tests__/engine/fixtures.js";
import { bind, cached, inStream, witness, type BindingEvent } from "../bind.js";
import { DecodeError } from "../events.js";
import { fold, snapshotMap } from "../fold.js";
import { SNAPSHOT } from "../../contract.js";
import { SnapshotError } from "../load.js";
import { Order, decodeText, encode, order, orderState, type OrderState } from "./fixtures.js";

describe("streams: run", () => {
  it("decides, appends under the fence, and returns the state just after the command's events", async () => {
    await using ledger = createLedger();
    const seen: BindingEvent[] = [];
    const orders = bind(ledger, order, { observe: (e) => void seen.push(e) });
    const placed = await orders.run("order/1", "place", { sku: "a", qty: 2 }, { writeId: "p1" });
    expect(placed).toMatchObject({
      kind: "ok",
      next: 1,
      replayed: false,
      state: { status: "new", lines: [{ sku: "a", qty: 2 }], seen: 1 },
    });
    const paid = await orders.run("order/1", "pay", { amount: 10 }, { writeId: "p2" });
    expect(paid).toMatchObject({
      kind: "ok",
      next: 2,
      state: { status: "paid", total: 10, seen: 2 },
    });
    expect((await orders.load("order/1")).state).toEqual(paid.kind === "ok" ? paid.state : null);
    expect(seen).toEqual([
      {
        kind: "ran",
        stream: "order/1",
        command: "place",
        attempts: 1,
        appended: 1,
        replayed: false,
      },
      { kind: "ran", stream: "order/1", command: "pay", attempts: 1, appended: 1, replayed: false },
    ]);
  });

  it("a refusal and an empty decision append nothing", async () => {
    await using ledger = createLedger();
    const seen: BindingEvent[] = [];
    const orders = bind(ledger, order, { observe: (e) => void seen.push(e) });
    expect(await orders.run("order/1", "ship", { carrier: "ups" }, { writeId: "s1" })).toEqual({
      kind: "refused",
      reason: "cannot ship while new",
      state: orderState.init(),
      next: 0,
    });
    expect(await orders.run("order/1", "touch", undefined, { writeId: "t1" })).toMatchObject({
      kind: "ok",
      next: 0,
    });
    expect(await ledger.info("order/1")).toBeNull();
    await orders.run("order/1", "pay", { amount: 1 }, { writeId: "p" });
    expect(await orders.run("order/1", "pay", { amount: 1 }, { writeId: "p2" })).toMatchObject({
      kind: "refused",
      reason: "already paid",
      detail: "paid",
      next: 1,
    });
    expect(seen.map((e) => e.kind)).toEqual(["refused", "ran", "ran", "refused"]);
  });

  it("absorbs a rival's append into the state and decides again; gives up as contended after the budget", async () => {
    const store = memory({ partitions: 1 });
    const rival = bind(createLedger(store), order);
    let rivals = 0;
    const contended = createLedger(
      scripted(
        {
          commit: async (...args) => {
            if (rivals-- > 0)
              await rival.run(
                args[0],
                "place",
                { sku: `r${rivals}`, qty: 1 },
                { writeId: `r${rivals}` },
              );
            return store.commit(...args);
          },
        },
        store,
      ),
    );
    const seen: BindingEvent[] = [];
    const orders = bind(contended, order, {
      budget: { attempts: 3 },
      observe: (e) => void seen.push(e),
    });

    rivals = 1;
    const paid = await orders.run("order/1", "pay", { amount: 5 }, { writeId: "p1" });
    expect(paid).toMatchObject({
      kind: "ok",
      next: 2,
      state: { status: "paid", lines: [{ sku: "r0", qty: 1 }], seen: 2 },
    });
    expect(seen.at(-1)).toMatchObject({ kind: "ran", attempts: 2 });

    rivals = 10;
    const stuck = await orders.run("order/2", "pay", { amount: 5 }, { writeId: "p2" });
    expect(stuck).toMatchObject({ kind: "contended", attempts: 3 });
    expect(seen.at(-1)).toEqual({
      kind: "contended",
      stream: "order/2",
      command: "pay",
      attempts: 3,
    });
    if (stuck.kind !== "contended") throw new Error(stuck.kind);
    expect(stuck.state.lines).toHaveLength(2);
    expect((await store.load("order/2", "p2")).receipt).toBeNull();
  });

  it("a retried writeId replays: the decider does not run again, the result says where it landed and carries the head state", async () => {
    await using ledger = createLedger();
    const seen: BindingEvent[] = [];
    const orders = bind(ledger, order, { observe: (e) => void seen.push(e) });
    await orders.run("order/1", "pay", { amount: 10 }, { writeId: "pay-1" });
    await orders.run("order/1", "ship", { carrier: "ups" }, { writeId: "ship-1" });
    seen.length = 0;
    const again = await orders.run("order/1", "pay", { amount: 10 }, { writeId: "pay-1" });
    expect(again).toMatchObject({
      kind: "ok",
      replayed: true,
      next: 2,
      landed: { first: 0, last: 0 },
      state: { status: "shipped", total: 10 },
    });
    expect(seen).toEqual([
      { kind: "ran", stream: "order/1", command: "pay", attempts: 1, appended: 0, replayed: true },
    ]);
  });

  it("seals when asked, and every later run is told so", async () => {
    await using ledger = createLedger();
    const orders = bind(ledger, order);
    await orders.run("order/1", "pay", { amount: 1 }, { writeId: "p", seal: true });
    expect(await orders.run("order/1", "ship", { carrier: "x" }, { writeId: "s" })).toMatchObject({
      kind: "sealed",
      next: 2,
    });
    expect(
      await orders.run("order/1", "touch", undefined, { writeId: "t", seal: true }),
    ).toMatchObject({ kind: "sealed", next: 2 });
  });

  it("serialises runs on one stream within the process, so they never conflict with each other", async () => {
    await using ledger = createLedger();
    const seen: BindingEvent[] = [];
    const orders = bind(ledger, order, { observe: (e) => void seen.push(e) });
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        orders.run("order/1", "place", { sku: `s${i}`, qty: 1 }, { writeId: `w${i}` }),
      ),
    );
    expect(results.map((r) => r.kind)).toEqual(Array(8).fill("ok"));
    expect(seen.every((e) => e.kind === "ran" && e.attempts === 1)).toBe(true);
    expect((await orders.load("order/1")).state.lines.map((l) => l.sku)).toEqual(
      Array.from({ length: 8 }, (_, i) => `s${i}`),
    );
  });

  it("stamps meta from the binding, the call, or the proposal, in that order of precedence reversed", async () => {
    await using ledger = createLedger();
    const orders = bind(ledger, order, { meta: ({ command }) => encode(`by:${command}`) });
    await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    await orders.run(
      "order/1",
      "place",
      { sku: "b", qty: 1 },
      { writeId: "b", meta: encode("call") },
    );
    const page = await ledger.read("order/1", 0);
    if (page.kind !== "entries") throw new Error(page.kind);
    expect(page.entries.map((e) => decodeText(e.meta))).toEqual(["by:place", "call"]);
    expect(
      JSON.parse(
        decodeText(witness([{ stream: "x", next: 2, lastHash: new Uint8Array([1, 255]) }]))!,
      ),
    ).toEqual({
      witnessed: [{ stream: "x", next: 2, lastHash: "01ff" }],
    });
  });

  it("refuses to run without a writeId or with an unknown command, and surfaces a decode error from the stream", async () => {
    await using ledger = createLedger();
    const orders = bind(ledger, order);
    await expect(orders.run("order/1", "pay", { amount: 1 }, { writeId: "" })).rejects.toThrow(
      /writeId/,
    );
    await expect(
      orders.run("order/1", "refund" as never, {} as never, { writeId: "r" }),
    ).rejects.toThrow(/not a command/);
    await ledger.append("order/1", {
      expect: { next: 0 },
      entries: [{ type: "paid.v1", data: encode("[]") }],
      writeId: "bad",
    });
    await expect(orders.run("order/1", "pay", { amount: 1 }, { writeId: "p" })).rejects.toThrow(
      DecodeError,
    );
  });
});

describe("streams: snapshots", () => {
  const count = fold(Order, { name: "count", version: 1, init: () => 0, apply: (n) => n + 1 });

  it("in-stream: archives the prefix behind a $snapshot entry carrying every listed fold, and folds from it", async () => {
    await using ledger = createLedger();
    const orders = bind(ledger, order, { snapshots: inStream({ every: 3, folds: [count] }) });
    for (let i = 0; i < 5; i++)
      await orders.run("order/1", "place", { sku: `s${i}`, qty: 1 }, { writeId: `w${i}` });
    const info = (await ledger.info("order/1"))!;
    expect(info.lowWater).toBe(3);
    expect(info.next).toBe(6);
    const page = await ledger.read("order/1", 3, 1);
    if (page.kind !== "entries") throw new Error(page.kind);
    expect(page.entries[0]).toMatchObject({ type: SNAPSHOT, snapshot: true, seq: 3 });

    const loaded = await orders.load("order/1");
    expect(loaded.state.lines.map((l) => l.sku)).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    expect(loaded.state.seen).toBe(5);
    expect(await bind(ledger, { fold: count, handlers: {} }).load("order/1")).toMatchObject({
      state: 5,
    });

    const unlisted = fold(Order, { name: "other", version: 1, init: () => 0, apply: (n) => n });
    await expect(bind(ledger, { fold: unlisted, handlers: {} }).load("order/1")).rejects.toThrow(
      SnapshotError,
    );
    const marks: string[] = [];
    for await (const item of orders.history("order/1"))
      marks.push(item.kind === "archived" ? `archived@${item.lowWater}` : item.event.type);
    expect(marks).toEqual(["archived@3", "placed", "placed"]);
  });

  it("cached: puts a snapshot every N entries and uses it on the next load, unless the chain says otherwise", async () => {
    await using ledger = createLedger();
    const store = snapshotMap<OrderState>();
    const seen: BindingEvent[] = [];
    const orders = bind(ledger, order, {
      snapshots: cached(store, { every: 2 }),
      observe: (e) => void seen.push(e),
    });
    await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    expect(store.size).toBe(0);
    await orders.run("order/1", "place", { sku: "b", qty: 1 }, { writeId: "b" });
    expect(store.size).toBe(1);
    const snapshot = (await store.get({ fold: "order-state", version: 1, stream: "order/1" }))!;
    expect(snapshot).toMatchObject({ upTo: 2, state: { seen: 2 } });

    seen.length = 0;
    await orders.run("order/1", "pay", { amount: 3 }, { writeId: "c" });
    expect(seen[0]).toEqual({
      kind: "snapshotUsed",
      stream: "order/1",
      fold: "order-state@1",
      upTo: 2,
    });

    await store.put({ ...snapshot, hashAt: new Uint8Array(32) });
    seen.length = 0;
    const loaded = await orders.load("order/1");
    expect(loaded.state).toMatchObject({ status: "paid", total: 3, seen: 3 });
    expect(seen[0]).toMatchObject({ kind: "snapshotRejected", reason: "hash" });
  });
});
