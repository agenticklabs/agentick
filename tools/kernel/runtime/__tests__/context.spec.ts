import { describe, expect, it } from "vitest";
import { Context } from "../context.ts";
import { Owner } from "../owner.ts";
import { rootContext } from "../../substrate/memory.ts";
import { tick } from "./fixtures.ts";

describe("Context", () => {
  it("a root context is frozen and its signal is its owner's", async () => {
    await using owner = new Owner("root");
    const root = rootContext(owner);
    expect(Object.isFrozen(root)).toBe(true);
    expect(root.signal).toBe(owner.signal);
  });

  it("child() returns a new frozen record and leaves the parent unchanged", async () => {
    await using owner = new Owner("root");
    const parent = rootContext(owner);
    const snapshot = { ...parent };
    const child = Context.child(parent, { principal: "7:32728" });
    expect(child).not.toBe(parent);
    expect(Object.isFrozen(child)).toBe(true);
    expect(child.principal).toBe("7:32728");
    expect(parent).toEqual(snapshot);
    expect(parent.principal).toBeUndefined();
  });

  it("child() carries symbol-keyed extension slots", async () => {
    await using owner = new Owner("root");
    const slot = Symbol("state");
    const parent = Context.child(rootContext(owner), { [slot]: "value" });
    expect(Context.child(parent, { actor: "a" })[slot]).toBe("value");
  });

  it("child() with a new owner moves the signal to that owner's", async () => {
    await using owner = new Owner("root");
    const execution = owner.child("execution");
    const child = Context.child(rootContext(owner), { owner: execution });
    expect(child.signal).toBe(execution.signal);
  });

  it("current() is undefined outside any run", () => {
    expect(Context.current()).toBeUndefined();
  });

  it("current() inside nested async runs returns the innermost context, then restores the outer", async () => {
    await using owner = new Owner("root");
    const outer = rootContext(owner);
    const inner = Context.child(outer, { actor: "inner" });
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
    const a = Context.child(rootContext(owner), { actor: "a" });
    const b = Context.child(rootContext(owner), { actor: "b" });
    const actorAfter = (ctx: Context, ms: number) =>
      Context.run(ctx, async () => {
        await tick(ms);
        return Context.current()?.actor;
      });
    expect(await Promise.all([actorAfter(a, 10), actorAfter(b, 1)])).toEqual(["a", "b"]);
  });
});
