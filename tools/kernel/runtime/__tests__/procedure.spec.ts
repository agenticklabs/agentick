import { describe, expect, it } from "vitest";
import { Context } from "../context.ts";
import { operation } from "../operation.ts";
import { proceed, veto, Vetoed } from "../outcome.ts";
import { OwnerClosed, Owner } from "../owner.ts";
import { asMiddleware, procedure, type Middleware } from "../procedure.ts";
import { OutputInvalid, SchemaViolation, validate } from "../schema.ts";
import { CommandDeclarationError, jsonSchema } from "@agentick/spec";
import { memorySubstrate, rootContext } from "../../substrate/memory.ts";
import { anything, schema, tick, untilAborted } from "./fixtures.ts";

interface Echo {
  readonly text: string;
}
const isEcho = (v: unknown): v is Echo =>
  typeof v === "object" && v !== null && typeof (v as Echo).text === "string";

const Echo = operation("test:echo", {
  surface: "test",
  input: schema(isEcho),
  output: schema((v): v is string => typeof v === "string"),
});
const Outer = operation("test:outer", { surface: "test", input: anything, output: anything });

function setup() {
  const substrate = memorySubstrate();
  const owner = new Owner("root");
  return { owner, journal: substrate.journal, root: rootContext(owner, substrate) };
}

describe("operation", () => {
  it("returns a frozen descriptor whose boundary defaults to none", () => {
    expect(Object.isFrozen(Echo)).toBe(true);
    expect(Echo.boundary).toBe("none");
    const Auto = operation("test:auto", {
      surface: "test",
      input: anything,
      output: anything,
      boundary: "auto",
    });
    expect(Auto.boundary).toBe("auto");
  });

  it("a name outside its declared surface throws CommandDeclarationError at declaration", () => {
    const misnamed = () =>
      operation("tick", { surface: "loop", input: anything, output: anything });
    expect(misnamed).toThrow(CommandDeclarationError);
    expect(misnamed).toThrow(/prefix must match the declaring surface "loop"/);
  });
});

describe("validate", () => {
  const positive = jsonSchema<number>(
    { type: "number", exclusiveMinimum: 0 },
    {
      validator: (value) =>
        typeof value === "number" && value > 0
          ? { value }
          : { issues: [{ message: "not positive", path: ["n"] }] },
    },
  );

  it("returns the value as a succeeded outcome", async () => {
    await expect(validate(positive, 3)).resolves.toEqual({ kind: "succeeded", value: 3 });
  });

  it("returns a violation as a failed SchemaViolation outcome with the validator's issues, never a throw", async () => {
    const outcome = await validate(positive, -1);
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(outcome.kind === "failed" && outcome.error).toBeInstanceOf(SchemaViolation);
    expect(outcome.kind === "failed" && outcome.error.issues).toEqual([
      { message: "not positive", path: ["n"] },
    ]);
  });

  it("a jsonSchema without a validator passes every value through", async () => {
    const shape = jsonSchema<{ n: number }>({ type: "object", required: ["n"] });
    await expect(validate(shape, "anything")).resolves.toEqual({
      kind: "succeeded",
      value: "anything",
    });
  });
});

describe("procedure", () => {
  it("journals one start and one succeeded end per call, keyed by the operation name", async () => {
    const { root, journal } = setup();
    const echo = procedure(Echo, async (input: Echo) => input.text);
    await expect(echo({ text: "hi" }, root)).resolves.toBe("hi");
    expect(journal.entries).toHaveLength(1);
    expect(journal.entries[0]).toMatchObject({
      op: { name: "test:echo" },
      outcome: { kind: "succeeded", value: "hi" },
    });
    expect(journal.entries[0]?.op.parentId).toBeUndefined();
  });

  it("the start digest is stable across key order and differs across inputs", async () => {
    const { root, journal } = setup();
    const take = procedure(Outer, async () => undefined);
    await take({ a: 1, b: { c: 2, d: 3 } }, root);
    await take({ b: { d: 3, c: 2 }, a: 1 }, root);
    await take({ a: 2 }, root);
    const [first, second, third] = journal.entries.map((entry) => entry.digest);
    expect(first).toBe(second);
    expect(first).not.toBe(third);
  });

  it("a nested call gets a fresh op id parented by the calling operation's id", async () => {
    const { root, journal } = setup();
    const echo = procedure(Echo, async (input: Echo) => input.text);
    const outer = procedure(Outer, async (_input, ctx) => echo({ text: "inner" }, ctx));
    await outer({}, root);
    const [outerEntry, innerEntry] = journal.entries;
    expect(innerEntry?.op.parentId).toBe(outerEntry?.op.id);
    expect(innerEntry?.op.id).not.toBe(outerEntry?.op.id);
  });

  it("the handler's ctx is the current context while it runs", async () => {
    const { root } = setup();
    const same = procedure(Outer, async (_input, ctx) => Context.current() === ctx);
    await expect(same({}, root)).resolves.toBe(true);
  });

  it("invalid input never reaches the handler and is journaled as failed", async () => {
    const { root, journal } = setup();
    let ran = false;
    const echo = procedure(Echo, async (input: Echo) => {
      ran = true;
      return input.text;
    });
    await expect(echo({ text: 42 } as unknown as Echo, root)).rejects.toBeInstanceOf(
      SchemaViolation,
    );
    expect(ran).toBe(false);
    expect(journal.entries[0]?.outcome).toMatchObject({ kind: "failed" });
  });

  it("a handler that throws is journaled as failed and the error is rethrown", async () => {
    const { root, journal } = setup();
    const boom = new Error("boom");
    const fails = procedure(Outer, async () => {
      throw boom;
    });
    await expect(fails({}, root)).rejects.toBe(boom);
    expect(journal.entries[0]?.outcome).toEqual({ kind: "failed", error: boom });
  });

  it("middleware runs in registration order, outermost first, and can transform the one input record", async () => {
    const { root } = setup();
    const order: string[] = [];
    const tag =
      (name: string): Middleware<Echo, string> =>
      async (input, _ctx, next) => {
        order.push(`${name} in`);
        const out = await next({ text: `${input.text}+${name}` });
        order.push(`${name} out`);
        return out;
      };
    const echo = procedure(Echo, async (input: Echo) => input.text)
      .use(tag("app"))
      .use(tag("session"));
    await expect(echo({ text: "x" }, root)).resolves.toBe("x+app+session");
    expect(order).toEqual(["app in", "session in", "session out", "app out"]);
  });

  it("use() returns a new frozen procedure and leaves the original unchanged", async () => {
    const { root } = setup();
    const base = procedure(Echo, async (input: Echo) => input.text);
    const wrapped = base.use(async (input, _ctx, next) => `[${await next(input)}]`);
    expect(wrapped).not.toBe(base);
    expect(Object.isFrozen(base)).toBe(true);
    expect(wrapped.op).toBe(base.op);
    await expect(base({ text: "x" }, root)).resolves.toBe("x");
    await expect(wrapped({ text: "x" }, root)).resolves.toBe("[x]");
  });

  it("a guard veto throws Vetoed with reason and code, and the handler does not run", async () => {
    const { root, journal } = setup();
    let ran = false;
    const guarded = procedure(Echo, async (input: Echo) => {
      ran = true;
      return input.text;
    }).use(asMiddleware((_input, ctx) => (ctx.actor ? veto("not the owner", "E_ACTOR") : proceed)));
    const call = guarded({ text: "x" }, Context.derive(root, { actor: "guest" }));
    await expect(call).rejects.toBeInstanceOf(Vetoed);
    await expect(call).rejects.toMatchObject({ message: "not the owner", vetoCode: "E_ACTOR" });
    expect(ran).toBe(false);
    expect(journal.entries[0]?.outcome).toMatchObject({ kind: "failed" });
  });

  it("a guard that proceeds passes the input through unchanged", async () => {
    const { root } = setup();
    const guarded = procedure(Echo, async (input: Echo) => input.text).use(
      asMiddleware(async () => proceed),
    );
    await expect(guarded({ text: "x" }, root)).resolves.toBe("x");
  });

  it("the handler runs under ctx.owner.run: closing the owner mid-handler aborts it, waits for it, and journals interrupted", async () => {
    const { root, owner, journal } = setup();
    const entered = Promise.withResolvers<void>();
    let settledBeforeClose = false;
    const waits = procedure(Outer, async (_input, ctx) => {
      entered.resolve();
      try {
        return await untilAborted(ctx.signal);
      } finally {
        await tick(10);
        settledBeforeClose = true;
      }
    });
    const call = waits({}, root);
    await entered.promise;
    expect(journal.entries[0]?.outcome).toBeUndefined();
    await owner[Symbol.asyncDispose]();
    expect(settledBeforeClose).toBe(true);
    await expect(call).rejects.toBeInstanceOf(OwnerClosed);
    expect(journal.entries[0]?.outcome).toMatchObject({ kind: "interrupted" });
  });

  it("a call on a closed owner is rejected with OwnerClosed and journaled as interrupted", async () => {
    const { root, owner, journal } = setup();
    await owner[Symbol.asyncDispose]();
    let ran = false;
    const late = procedure(Outer, async () => {
      ran = true;
    });
    await expect(late({}, root)).rejects.toBeInstanceOf(OwnerClosed);
    expect(ran).toBe(false);
    expect(journal.entries[0]?.outcome).toMatchObject({ kind: "interrupted" });
  });

  it("an output that violates op.output ends the record failed with OutputInvalid and rethrows it", async () => {
    const { root, journal } = setup();
    const lies = procedure(Echo, async () => 42 as unknown as string);
    const call = lies({ text: "x" }, root);
    await expect(call).rejects.toBeInstanceOf(OutputInvalid);
    await expect(call).rejects.not.toBeInstanceOf(SchemaViolation);
    expect(journal.entries[0]?.outcome).toMatchObject({
      kind: "failed",
      error: { name: "OutputInvalid" },
    });
  });
});
