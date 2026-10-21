import { describe, expect, it } from "vitest";

import { createLedger } from "../../engine.js";
import { memory } from "../../memory.js";
import { scripted } from "../../__tests__/engine/fixtures.js";
import { bind, cached, inStream, type BindingEvent } from "../bind.js";
import { refuse } from "../decider.js";
import { events, type Proposal } from "../events.js";
import { fold, snapshotMap } from "../fold.js";
import { load, SnapshotError } from "../load.js";
import { model, use } from "../model.js";
import { feedReadable, follow } from "../read.js";
import {
  Order,
  encode,
  order,
  orderState,
  schema,
  type OrderState,
  type Paid,
  type Placed,
} from "./fixtures.js";

/** One test per finding of review 7. */
describe("streams: what review 7 found", () => {
  it("a proposal pairs the event name with that event's data", () => {
    const paid: Proposal<typeof Order.defs> = { type: "paid", data: { amount: 1 } };
    // @ts-expect-error placed data under a paid name
    const wrong: Proposal<typeof Order.defs> = { type: "paid", data: { sku: "a", qty: 1 } };
    // @ts-expect-error not an event of the type
    const unknown: Proposal<typeof Order.defs> = { type: "refunded", data: {} };
    expect([paid, wrong, unknown].length).toBe(3);
  });

  it("decodes prototype names and versions with leading zeros as unknown, and refuses a bad version at declaration", async () => {
    await using ledger = createLedger();
    await ledger.append("order/1", {
      expect: { next: 0 },
      entries: [
        { type: "constructor.v1", data: encode("{}") },
        { type: "__proto__.v1", data: encode("{}") },
        { type: "paid.v01", data: encode('{"amount":1}') },
      ],
      writeId: "w",
    });
    const page = await ledger.read("order/1", 0);
    if (page.kind !== "entries") throw new Error(page.kind);
    expect(page.entries.map((e) => Order.decode(e).unknown)).toEqual([true, true, true]);
    const s = schema((v): v is string => typeof v === "string", "s");
    expect(() => events("x/*", { a: { v: 1.5, schema: s } })).toThrow(/positive integer/);
    expect(() => events("x/*", { a: { v: 2, schema: s, upcast: { 2: (o) => o } } })).toThrow(
      /below v2/,
    );
  });

  it("folds what a reader decodes: a normalising schema gives run and load the same state", async () => {
    const Tags = events("tag/*", {
      added: {
        v: 1,
        schema: {
          parse: (v: unknown) => {
            if (typeof v !== "string") throw new Error("string");
            return v.trim().toUpperCase();
          },
        },
      },
    });
    const tags = fold<string[]>()(Tags, {
      name: "tags",
      version: 1,
      init: () => [],
      apply: (s, e) => (e.type === "added" && !e.unknown && !e.redacted ? [...s, e.data] : s),
    });
    await using ledger = createLedger();
    const b = bind(ledger, {
      fold: tags,
      handlers: { add: (_s: string[], tag: string) => [{ type: "added", data: tag }] },
    });
    const ran = await b.run("tag/1", "add", " ups ", { writeId: "a" });
    expect(ran).toMatchObject({ kind: "ok", state: ["UPS"] });
    expect((await b.load("tag/1")).state).toEqual(["UPS"]);
  });

  it("a schema whose output is not its input still gives run and load the same state", async () => {
    const Wrap = events("wrap/*", {
      made: { v: 1, schema: { parse: (v: unknown) => ({ wrapped: v }) } },
    });
    const f = fold<unknown[]>()(Wrap, {
      name: "wrap",
      version: 1,
      init: () => [],
      apply: (s, e) => (e.unknown || e.redacted ? s : [...s, e.data]),
    });
    await using ledger = createLedger();
    const b = bind(ledger, {
      fold: f,
      handlers: { make: () => [{ type: "made", data: { wrapped: 1 } }] },
    });
    const ran = await b.run("wrap/1", "make", undefined, { writeId: "a" });
    expect(ran.kind === "ok" ? ran.state : null).toEqual((await b.load("wrap/1")).state);
  });

  it("the same command retried on another host while a rival appended is a replay, not a refusal or misuse", async () => {
    const store = memory({ partitions: 1 });
    const other = bind(createLedger(store), order);
    let during = 0;
    const view = scripted(
      {
        commit: async (...args) => {
          if (during-- > 0) {
            await other.run("order/1", "place", { sku: "r", qty: 1 }, { writeId: "rival" });
            await other.run("order/1", "pay", { amount: 5 }, { writeId: "pay-1" });
          }
          return store.commit(...args);
        },
      },
      store,
    );
    const mine = bind(createLedger(view), order);
    during = 1;
    const result = await mine.run("order/1", "pay", { amount: 5 }, { writeId: "pay-1" });
    expect(result).toMatchObject({
      kind: "ok",
      replayed: true,
      landed: { first: 1, last: 1 },
      state: { status: "paid", total: 5 },
    });
    const info = (await store.load("order/1", "pay-1")).receipt;
    expect(info?.first).toBe(1);
  });

  it("a writeId reused for a different command is answered as the first command's landing: the id is the command's identity", async () => {
    await using ledger = createLedger();
    const orders = bind(ledger, order);
    await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "w" });
    expect(await orders.run("order/1", "pay", { amount: 1 }, { writeId: "w" })).toMatchObject({
      kind: "ok",
      replayed: true,
      landed: { first: 0, last: 0 },
      state: { status: "new" },
    });
  });

  it("a cached snapshot puts on a cadence, and a replay with a cached snapshot ahead of the landing still carries the head state", async () => {
    await using ledger = createLedger();
    const snapshots = snapshotMap<OrderState>();
    const orders = bind(ledger, order, { snapshots: cached(snapshots, { every: 3 }) });
    for (let i = 0; i < 9; i++)
      await orders.run("order/1", "place", { sku: `s${i}`, qty: 1 }, { writeId: `w${i}` });
    expect(snapshots.puts).toBe(3);
    const again = await orders.run("order/1", "place", { sku: "s0", qty: 1 }, { writeId: "w0" });
    expect(again).toMatchObject({
      kind: "ok",
      replayed: true,
      landed: { first: 0, last: 0 },
      state: { seen: 9 },
    });
  });

  it("a replay of a landing archived behind an in-stream snapshot carries the head state, not init", async () => {
    await using ledger = createLedger();
    const orders = bind(ledger, order, { snapshots: inStream({ every: 3 }) });
    for (let i = 0; i < 4; i++)
      await orders.run("order/1", "place", { sku: `s${i}`, qty: 1 }, { writeId: `w${i}` });
    expect((await ledger.info("order/1"))!.lowWater).toBe(3);
    const again = await orders.run("order/1", "place", { sku: "s1", qty: 1 }, { writeId: "w1" });
    expect(again).toMatchObject({
      kind: "ok",
      replayed: true,
      landed: { first: 1, last: 1 },
      state: { seen: 4 },
    });
    await expect(load(ledger, orderState, "order/1", { until: 2 })).rejects.toThrow(SnapshotError);
    const atAnchor = await load(ledger, orderState, "order/1", { until: 3 });
    expect(atAnchor).toMatchObject({ next: 3, state: { seen: 3 } });
  });

  it("load(until) returns the hash at until - 1 across page boundaries, and the seal only once it is passed", async () => {
    await using ledger = createLedger();
    const orders = bind(ledger, order);
    for (let i = 0; i < 4; i++)
      await orders.run(
        "order/1",
        "place",
        { sku: `s${i}`, qty: 1 },
        { writeId: `w${i}`, seal: i === 3 },
      );
    const page = await ledger.read("order/1", 0, 10);
    if (page.kind !== "entries") throw new Error(page.kind);
    for (const until of [1, 2, 3, 4, 5]) {
      const at = await load(ledger, orderState, "order/1", { until, pageSize: 2 });
      expect(at.next, `until ${until}`).toBe(until);
      expect(at.lastHash, `until ${until}`).toEqual(page.entries[until - 1]!.hash);
      expect(at.sealed, `until ${until}`).toBe(until === 5);
    }
    expect((await load(ledger, orderState, "order/1")).state.seen).toBe(4);
  });

  it("the ledger's own entries are not events: a seal is not folded by run, load or the readers", async () => {
    await using ledger = createLedger(memory({ partitions: 1 }));
    const orders = bind(ledger, order);
    const sealed = await orders.run("order/1", "pay", { amount: 1 }, { writeId: "p", seal: true });
    expect(sealed).toMatchObject({ kind: "ok", next: 2, state: { seen: 1 } });
    expect((await orders.load("order/1")).state.seen).toBe(1);
    const kinds: string[] = [];
    for await (const item of orders.history("order/1"))
      kinds.push(item.kind === "event" ? item.event.type : item.kind);
    expect(kinds).toEqual(["paid"]);
    const controller = new AbortController();
    const seen: string[] = [];
    setTimeout(() => controller.abort(), 20);
    for await (const item of orders.follow({ signal: controller.signal }))
      seen.push(item.kind === "event" ? item.event.type : item.kind);
    expect(seen).toEqual(["paid"]);
  });

  it("follow yields a stale mark after a lossy failover and continues from where the feed resumes", async () => {
    const store = memory({ partitions: 1 });
    await using ledger = createLedger(store);
    const orders = bind(ledger, order);
    store.checkpoint();
    await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" });
    await orders.run("order/1", "place", { sku: "b", qty: 1 }, { writeId: "b" });
    const items = [];
    const controller = new AbortController();
    for await (const item of follow(ledger, Order, { signal: controller.signal })) {
      items.push(item);
      if (items.length === 2) break;
    }
    const checkpoint = items[1]!.kind === "event" ? items[1]!.checkpoint : null;
    store.failover();
    await orders.run("order/2", "pay", { amount: 1 }, { writeId: "c" });
    const resumed = [];
    const again = new AbortController();
    setTimeout(() => again.abort(), 50);
    for await (const item of follow(ledger, Order, { from: checkpoint, signal: again.signal }))
      resumed.push(item);
    expect(resumed.map((i) => i.kind)).toEqual(["stale", "event"]);
    expect(resumed[1]).toMatchObject({ kind: "event", stream: "order/2" });
  });

  it("cancelling a feedReadable wakes its pending wait", async () => {
    await using ledger = createLedger(memory({ partitions: 1 }));
    const reader = feedReadable(ledger).getReader();
    const pending = reader.read();
    await reader.cancel();
    await expect(pending).resolves.toMatchObject({ done: true });
  });

  it("two bindings over one ledger share the lane, so their runs on one stream never conflict", async () => {
    await using ledger = createLedger();
    const seen: BindingEvent[] = [];
    const a = bind(ledger, order, { observe: (e) => void seen.push(e) });
    const b = bind(ledger, order, { observe: (e) => void seen.push(e) });
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        (i % 2 ? a : b).run("order/1", "place", { sku: `s${i}`, qty: 1 }, { writeId: `w${i}` }),
      ),
    );
    expect(seen.every((e) => e.kind === "ran" && e.attempts === 1)).toBe(true);
    expect((await a.load("order/1")).state.lines).toHaveLength(6);
  });

  it("a model refuses event names that are its own members or applier keys", () => {
    const s = schema((v): v is string => typeof v === "string", "s");
    for (const name of ["name", "events", "fold", "decider", "stream", "unknown", "redacted"]) {
      expect(() =>
        model("m", {
          events: { [name]: { v: 1, schema: s } },
          state: () => 0,
          apply: { [name]: (n: number) => n } as never,
          commands: {},
        }),
      ).toThrow(/is taken/);
    }
  });

  it("an in-stream snapshot refuses a state the codec cannot round-trip, before archiving anything", async () => {
    const Tags = events("set/*", {
      added: { v: 1, schema: schema((v): v is string => typeof v === "string", "s") },
    });
    const sets = fold<Set<string>>()(Tags, {
      name: "set",
      version: 1,
      init: () => new Set(),
      apply: (s, e) => (e.unknown || e.redacted ? s : new Set([...s, e.data])),
    });
    await using ledger = createLedger();
    const b = bind(
      ledger,
      {
        fold: sets,
        handlers: { add: (_s: Set<string>, tag: string) => [{ type: "added", data: tag }] },
      },
      { snapshots: inStream({ every: 2 }) },
    );
    await b.run("set/1", "add", "a", { writeId: "a" });
    await b.run("set/1", "add", "b", { writeId: "b" });
    await expect(b.run("set/1", "add", "c", { writeId: "c" })).rejects.toThrow(SnapshotError);
    expect((await ledger.info("set/1"))!.lowWater).toBe(0);
  });

  it("a failing snapshot store or a throwing observer never fails a run that landed", async () => {
    await using ledger = createLedger();
    const seen: BindingEvent[] = [];
    const broken = {
      get: async () => null,
      put: async () => {
        throw new Error("store down");
      },
    };
    const orders = bind(ledger, order, {
      snapshots: cached(broken, { every: 1 }),
      observe: (e) => {
        seen.push(e);
        throw new Error("sink down");
      },
    });
    expect(
      (await orders.run("order/1", "place", { sku: "a", qty: 1 }, { writeId: "a" })).kind,
    ).toBe("ok");
    expect(seen.map((e) => e.kind)).toEqual(["snapshotFailed", "ran"]);
  });

  it("run retries when its fence fell below an archive that landed since it read", async () => {
    const store = memory({ partitions: 1 });
    const archiver = bind(createLedger(store), order, { snapshots: inStream({ every: 2 }) });
    let once = true;
    const view = scripted(
      {
        commit: async (...args) => {
          if (once) {
            once = false;
            await archiver.run("order/1", "place", { sku: "x", qty: 1 }, { writeId: "x" });
            await archiver.run("order/1", "place", { sku: "y", qty: 1 }, { writeId: "y" });
            await archiver.run("order/1", "place", { sku: "z", qty: 1 }, { writeId: "z" });
          }
          return store.commit(...args);
        },
      },
      store,
    );
    const mine = bind(createLedger(view), order);
    const result = await mine.run("order/1", "pay", { amount: 1 }, { writeId: "p" });
    expect(result).toMatchObject({
      kind: "ok",
      state: {
        status: "paid",
        lines: [
          { sku: "x", qty: 1 },
          { sku: "y", qty: 1 },
          { sku: "z", qty: 1 },
        ],
      },
    });
  });

  it("the one-declaration rung stays usable by a first user: refuse, literals, use by id", async () => {
    interface S {
      status: "new" | "paid";
      lines: Placed[];
      total: number;
    }
    const Orders = model<S>()("orders", {
      events: {
        placed: {
          v: 1,
          schema: schema((v): v is Placed => typeof v === "object" && v !== null, "Placed"),
        },
        paid: {
          v: 1,
          schema: schema((v): v is Paid => typeof v === "object" && v !== null, "Paid"),
        },
      },
      state: () => ({ status: "new", lines: [], total: 0 }),
      apply: {
        placed: (s, e) => ({ ...s, lines: [...s.lines, e.data] }),
        paid: (s, e) => ({ ...s, status: "paid", total: s.total + e.data.amount }),
      },
      commands: {
        place: (s, cmd: Placed) =>
          s.status === "new" ? [{ type: "placed", data: cmd }] : refuse("closed"),
        pay: (s, cmd: { amount: number }) =>
          s.status === "new" ? [{ type: "paid", data: cmd }] : refuse("paid"),
      },
    });
    await using ledger = createLedger();
    const repo = use(ledger, Orders);
    expect((await repo.run("1", "place", { sku: "a", qty: 1 }, { writeId: "a" })).kind).toBe("ok");
    expect(await repo.run("1", "pay", { amount: 3 }, { writeId: "b" })).toMatchObject({
      kind: "ok",
      state: { status: "paid", total: 3 },
    });
    expect(await repo.run("1", "pay", { amount: 3 }, { writeId: "c" })).toMatchObject({
      kind: "refused",
      reason: "paid",
    });
  });
});
