import { describe, expect, it, vi } from "vitest";
import { Context } from "../context.ts";
import { Owner } from "../owner.ts";
import { LOG_TOPIC, type LogSignal } from "../../substrate/bus.ts";
import { rootContext } from "../../substrate/memory.ts";
import { tick } from "./fixtures.ts";

describe("Context", () => {
  it("a root context is frozen and its signal is its owner's", async () => {
    await using owner = new Owner("root");
    const root = rootContext(owner);
    expect(Object.isFrozen(root)).toBe(true);
    expect(root.signal).toBe(owner.signal);
  });

  it("derive() returns a new frozen record and leaves the parent unchanged", async () => {
    await using owner = new Owner("root");
    const parent = rootContext(owner);
    const snapshot = { ...parent };
    const child = Context.derive(parent, { principal: "7:32728" });
    expect(child).not.toBe(parent);
    expect(Object.isFrozen(child)).toBe(true);
    expect(child.principal).toBe("7:32728");
    expect(parent).toEqual(snapshot);
    expect(parent.principal).toBeUndefined();
  });

  it("derive() carries spec scope fields and named extensions to every descendant", async () => {
    await using owner = new Owner("root");
    const scope = {
      appId: "app",
      sessionId: "s1",
      executionId: "e1",
      tickId: "e1:2",
      tick: 2,
      spawnPath: ["s0"],
      principal: "acme/u1",
      requestId: "r1",
      traceparent: "00-abc-def-01",
      source: "slack",
    };
    const child = Context.derive(Context.derive(rootContext(owner), scope), { actor: "a" });
    expect(child).toMatchObject({ ...scope, actor: "a" });
  });

  it("derive() with a new owner moves the signal to that owner's", async () => {
    await using owner = new Owner("root");
    const execution = owner.use(new Owner("execution", { parentSignal: owner.signal }));
    const child = Context.derive(rootContext(owner), { owner: execution });
    expect(child.signal).toBe(execution.signal);
  });

  it("current() is undefined outside any run", () => {
    expect(Context.current()).toBeUndefined();
  });

  it("current() inside nested async runs returns the innermost context, then restores the outer", async () => {
    await using owner = new Owner("root");
    const outer = rootContext(owner);
    const inner = Context.derive(outer, { actor: "inner" });
    const seen: (Context | undefined)[] = [];
    await Context.run(outer, async () => {
      await tick();
      seen.push(Context.current());
      await Context.run(inner, async () => {
        await tick();
        seen.push(Context.current());
      });
      await tick();
      seen.push(Context.current());
    });
    expect(seen).toEqual([outer, inner, outer]);
    expect(seen[1]).toBe(inner);
  });

  it("concurrent runs do not see each other's context", async () => {
    await using owner = new Owner("root");
    const a = Context.derive(rootContext(owner), { actor: "a" });
    const b = Context.derive(rootContext(owner), { actor: "b" });
    const actorAfter = (ctx: Context, ms: number) =>
      Context.run(ctx, async () => {
        await tick(ms);
        return Context.current()?.actor;
      });
    expect(await Promise.all([actorAfter(a, 10), actorAfter(b, 1)])).toEqual(["a", "b"]);
  });

  it("log.with() binds fields into the published log signal", async () => {
    await using owner = new Owner("root");
    const ctx = rootContext(owner);
    const seen: LogSignal[] = [];
    using _ = ctx.bus.subscribe<LogSignal>(LOG_TOPIC, (signal) => void seen.push(signal));
    ctx.log.with({ requestId: "r1" }).warning({ msg: "slow" });
    ctx.log("info", "plain");
    expect(seen).toEqual([
      { address: "root", level: "warning", data: { requestId: "r1", msg: "slow" } },
      { address: "root", level: "info", data: "plain" },
    ]);
  });

  it("a log after its bus node closes reaches the console", async () => {
    const owner = new Owner("root");
    const ctx = rootContext(owner);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      ctx.bus[Symbol.dispose]();
      ctx.log.warning({ msg: "late" });
      expect(warn).toHaveBeenCalledWith("[root] warning", { msg: "late" });
    } finally {
      warn.mockRestore();
      await owner[Symbol.asyncDispose]();
    }
  });
});
