import { describe, expect, it } from "vitest";
import { operation } from "../../runtime/operation.ts";
import { Owner } from "../../runtime/owner.ts";
import { veto } from "../../runtime/outcome.ts";
import { anything } from "../../runtime/__tests__/fixtures.ts";
import { AddressNotFound, HandlerError } from "../../substrate/inbox.ts";
import { InterceptorRegistry } from "../../runtime/registry.ts";
import { Scope } from "../../runtime/scope.ts";
import { memorySubstrate } from "../../substrate/memory.ts";
import { Harness, UnknownOperation } from "../harness.ts";

const Greet = operation("test:greet", { surface: "test", input: anything, output: anything });

function setup() {
  const substrate = memorySubstrate();
  const owner = new Owner("app");
  const root = Scope.root({ address: "app", owner, substrate });
  const app = root.interceptors;
  const ctx = root.ctx;
  const harness = new Harness(root.child("session:h1"));
  const deliver = (op: string, input: unknown, id = crypto.randomUUID()) =>
    substrate.inbox.deliver("app/session:h1", { id, op, input, ctx });
  return { substrate, owner, app, ctx, harness, deliver };
}

describe("InterceptorRegistry", () => {
  it("extend() keeps parent interceptors outermost: chainFor returns the parent's chain first, per operation name", () => {
    const parent = new InterceptorRegistry();
    const child = parent.extend();
    const a = async () => "a";
    const b = async () => "b";
    const other = async () => "other";
    child.add("op", b);
    parent.add("op", a);
    parent.add("elsewhere", other);
    expect(child.chainFor("op")).toEqual([a, b]);
    expect(parent.chainFor("op")).toEqual([a]);
  });
});

describe("Harness", () => {
  it("a message to its address runs the operation it names and returns the output", async () => {
    const { harness, deliver } = setup();
    harness.define(Greet, async (input) => `hello ${String(input)}`);
    await expect(deliver(Greet.name, "ada")).resolves.toBe("hello ada");
  });

  it("a message naming an operation the harness does not define fails with UnknownOperation", async () => {
    const { deliver } = setup();
    const delivered = deliver("test:nope", null);
    await expect(delivered).rejects.toBeInstanceOf(HandlerError);
    await expect(delivered).rejects.toMatchObject({ cause: expect.any(UnknownOperation) });
  });

  it("interceptors registered after define still apply, app-level outside harness-level", async () => {
    const { harness, app, deliver } = setup();
    harness.define(Greet, async (input) => [...(input as string[]), "handler"]);
    harness.use(Greet, (input, _ctx, next) => next([...(input as string[]), "session"]));
    app.add(Greet.name, (input: string[], _ctx: unknown, next: (i: string[]) => Promise<unknown>) =>
      next([...input, "app"]),
    );
    await expect(deliver(Greet.name, [])).resolves.toEqual(["app", "session", "handler"]);
  });

  it("a guard veto rejects the call before the handler", async () => {
    const { harness, deliver } = setup();
    let ran = false;
    harness.define(Greet, async () => (ran = true));
    harness.guard(Greet, () => veto("no"));
    await expect(deliver(Greet.name, null)).rejects.toMatchObject({
      cause: { name: "Vetoed", message: "no" },
    });
    expect(ran).toBe(false);
  });

  it("disposing the harness closes its owner and frees its address", async () => {
    const { harness, deliver, substrate } = setup();
    harness.define(Greet, async () => "hi");
    await harness[Symbol.asyncDispose]();
    expect(harness.scope.owner.signal.aborted).toBe(true);
    await expect(deliver(Greet.name, null)).rejects.toBeInstanceOf(AddressNotFound);
    expect(() => substrate.inbox.open("app/session:h1", async () => {})).not.toThrow();
  });

  it("the harness is placed in a sub-scope: closing the parent scope's owner closes the harness", async () => {
    const { harness, owner } = setup();
    await owner[Symbol.asyncDispose]();
    expect(harness.scope.owner.signal.aborted).toBe(true);
  });
});
