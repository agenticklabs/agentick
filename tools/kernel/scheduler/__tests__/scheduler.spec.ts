import { describe, expect, it, vi } from "vitest";
import { echoTool, messagesOf, setup } from "../../__conformance__/fixtures.ts";
import { Session } from "../../host/host.ts";
import { call, finish, say } from "../../model/scripted.ts";
import { tick } from "../../runtime/__tests__/fixtures.ts";
import { memoryStores } from "../../stores/index.ts";
import { MemorySchedulerStore, type ScheduledEntry } from "../scheduler.ts";

const receive = (id: string, dueAt: number, messages = id): ScheduledEntry => ({
  id,
  dueAt,
  sessionId: "s1",
  op: Session.Receive.name,
  input: { messages },
});

const users = async (stores: ReturnType<typeof memoryStores>) =>
  messagesOf(await stores.timeline.read("s1")).filter((m) => m.role === "user");

describe("MemorySchedulerStore", () => {
  it("schedule is idempotent by id, due(now) returns entries at or before now earliest first, cancel removes", async () => {
    const store = new MemorySchedulerStore();
    await store.schedule(receive("b", 20));
    await store.schedule(receive("a", 10));
    await store.schedule(receive("a", 10));
    await store.schedule(receive("c", 30));
    expect((await store.due(20)).map((e) => e.id)).toEqual(["a", "b"]);
    await store.cancel("a");
    expect((await store.due(Infinity)).map((e) => e.id)).toEqual(["b", "c"]);
  });
});

describe("scheduler connector", () => {
  it("a scheduled message delivers at dueAt with source scheduler", async () => {
    const { host, stores } = await setup({ turns: [[say("ok"), finish()]] });
    const dueAt = Date.now() + 30;
    await host.scheduler.schedule(receive("wake-me", dueAt));
    await tick(10);
    expect(await users(stores)).toHaveLength(0);
    await vi.waitFor(async () => expect(await users(stores)).toHaveLength(1));
    expect(Date.now()).toBeGreaterThanOrEqual(dueAt);
    expect((await users(stores))[0]?.metadata?.["source"]).toBe("scheduler");
  });

  it("scheduling the same id twice delivers once", async () => {
    const { host, stores } = await setup({ turns: [[say("ok"), finish()]] });
    const dueAt = Date.now() + 5;
    await host.scheduler.schedule(receive("once", dueAt));
    await host.scheduler.schedule(receive("once", dueAt));
    await vi.waitFor(async () => expect(await users(stores)).toHaveLength(1));
    await tick(20);
    expect(await users(stores)).toHaveLength(1);
  });

  it("cancel prevents delivery", async () => {
    const { host, stores } = await setup({ turns: [[say("ok"), finish()]] });
    await host.scheduler.schedule(receive("never", Date.now() + 5));
    await host.scheduler.cancel("never");
    await tick(20);
    expect(await users(stores)).toHaveLength(0);
  });

  it("an entry scheduled by a host that stopped delivers once from the next host's hydrate", async () => {
    const stores = memoryStores();
    const scheduler = new MemorySchedulerStore();
    const first = await setup({ turns: [[say("ok"), finish()]], host: { stores, scheduler } });
    await first.host.scheduler.schedule(receive("survives", Date.now() + 20));
    await first.host[Symbol.asyncDispose]();
    await tick(30);
    expect(await users(stores)).toHaveLength(0);
    await setup({ turns: [[say("ok"), finish()]], host: { stores, scheduler } });
    await vi.waitFor(async () => expect(await users(stores)).toHaveLength(1));
    await setup({ turns: [[say("ok"), finish()]], host: { stores, scheduler } });
    await tick(20);
    expect(await users(stores)).toHaveLength(1);
  });
});

describe("ctx.sleep — a durable wait step", () => {
  it("ctx.sleep ends the drive and the delivery re-drives it at the right tick", async () => {
    let naps = 0;
    const { session, stores, model, host } = await setup({
      turns: [
        [say("first"), finish()],
        [...call("c1", "nap"), finish("tool_use")],
        [say("awake"), finish()],
      ],
      tools: [
        echoTool("nap", async (_input, ctx) => {
          naps++;
          await ctx.sleep(until);
          return "rested";
        }),
      ],
    });
    await (
      await session.send({ messages: "warm up" })
    ).result;
    const until = Date.now() + 30;
    const turn = await session.send({ messages: "nap" });
    expect(await turn.result).toMatchObject({ status: "parked", ticks: 1 });
    const parked = await stores.executions.get(turn.executionId);
    expect(parked).toMatchObject({ status: "running", tick: 0 });
    expect(parked?.lease).toBeUndefined();
    expect(parked?.steps["tool:0:c1"]).toMatchObject({ status: "parked" });
    await vi.waitFor(async () =>
      expect((await stores.executions.get(turn.executionId))?.status).toBe("completed"),
    );
    expect(Date.now()).toBeGreaterThanOrEqual(until);
    expect(naps).toBe(2);
    expect(model.requests).toHaveLength(3);
    const done = await stores.executions.get(turn.executionId);
    expect(done?.tick).toBe(1);
    expect(done?.steps["sleep:0:c1:1"]).toMatchObject({ status: "done" });
    const drives = host.substrate.journal.read({
      prefix: "loop:drive",
      executionId: turn.executionId,
    });
    expect(drives).toHaveLength(2);
  });

  it("the first call's deadline is durable: a handler that computes Date.now() + ms on every run still wakes once", async () => {
    let naps = 0;
    const { session, stores } = await setup({
      turns: [
        [...call("c1", "nap"), finish("tool_use")],
        [say("awake"), finish()],
      ],
      tools: [
        echoTool(
          "nap",
          async (_input, ctx) => (naps++, await ctx.sleep(Date.now() + 20), "rested"),
        ),
      ],
    });
    const turn = await session.send({ messages: "nap" });
    await vi.waitFor(
      async () => expect((await stores.executions.get(turn.executionId))?.status).toBe("completed"),
      { timeout: 500 },
    );
    expect(naps).toBe(2);
  });

  it("a sleep that comes due while its own drive is still finishing a sibling re-drives as soon as that drive parks", async () => {
    const { session, stores } = await setup({
      turns: [
        [...call("c1", "nap"), ...call("c2", "slow"), finish("tool_use")],
        [say("awake"), finish()],
      ],
      tools: [
        echoTool("nap", async (_input, ctx) => (await ctx.sleep(Date.now() + 5), "rested")),
        echoTool("slow", async () => (await tick(40), "slow done")),
      ],
    });
    const turn = await session.send({ messages: "nap" });
    expect(await turn.result).toMatchObject({ status: "parked" });
    await vi.waitFor(
      async () => expect((await stores.executions.get(turn.executionId))?.status).toBe("completed"),
      { timeout: 500 },
    );
  });
});
