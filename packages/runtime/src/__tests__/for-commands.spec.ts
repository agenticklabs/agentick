/** `forCommands`: an interceptor kept to some commands is left out of every other operation. */

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  BaseHarness,
  LocalEventBus,
  LocalInbox,
  MemoryJournal,
  commandGuardMiddleware,
  composeMiddleware,
  forCommands,
  hooksToMiddlewares,
  interceptorKind,
  liftMiddleware,
  tagInterceptor,
  withCallMiddleware,
  withContext,
  type InterceptorCtx,
} from "@agentick/runtime";
import { HandlerError, type Middleware } from "@agentick/spec";

declare module "../substrate/base-harness.js" {
  interface CommandRegistry {
    "tool:run": { input: string; output: string };
    "tool:run_stream": { input: string; output: string };
    "tool:list": { input: string; output: string };
  }
}

type AnyMiddleware = Middleware<unknown, unknown, unknown>;

class Probe extends BaseHarness<"tool"> {
  private seq = 0;
  constructor() {
    super("tool", "probe", new MemoryJournal(), new LocalEventBus(), new LocalInbox(), {});
  }
  protected handleMessage() {
    return Effect.fail(new HandlerError({ cause: new Error("n/a") }));
  }
  op(name: string, body: () => Effect.Effect<unknown, unknown> = () => Effect.succeed(name)) {
    return this.runOperation(
      { opId: `${name}:${this.seq++}`, surface: "tool", name, scope: {}, input: name },
      body,
    );
  }
}

async function probe(): Promise<Probe> {
  const harness = new Probe();
  await harness.ready;
  return harness;
}

/** Says when it is composed into an operation, not only when it acts. */
function watched(
  mw: AnyMiddleware,
  command: "tool:run",
): { mw: AnyMiddleware; composed: string[] } {
  const composed: string[] = [];
  const scoped = forCommands(command, mw);
  const watching = new Proxy(scoped, {
    apply(target, self, args: [unknown, never]) {
      composed.push(args[0] as string);
      return Reflect.apply(target, self, args);
    },
  });
  return { mw: watching, composed };
}

describe("forCommands", () => {
  it("is not even composed into another command's operation", async () => {
    const harness = await probe();
    const { mw, composed } = watched((input, next) => next(input), "tool:run");
    harness.fx.use(mw);
    await Effect.runPromise(harness.op("tool:list"));
    await Effect.runPromise(harness.op("tool:run"));
    await Effect.runPromise(withCallMiddleware([mw], harness.op("tool:list")));
    expect(composed).toEqual(["tool:run"]);
  });

  it("acts on each of several commands, however the operation spells its name", async () => {
    const harness = await probe();
    const seen: unknown[] = [];
    harness.fx.use(
      forCommands(["tool:run", "tool:run_stream"], (input, next) => {
        seen.push(input);
        return next(input);
      }),
    );
    for (const name of ["tool:run", "tool:command:run_stream", "tool:list", "tool:run-streams"]) {
      await Effect.runPromise(harness.op(name));
    }
    expect(seen).toEqual(["tool:run", "tool:command:run_stream"]);
  });

  it("keeps to its commands where no runner has left it out", async () => {
    let acted = 0;
    const mw = forCommands("tool:run", (input, next) => {
      acted++;
      return next(input);
    });
    const run = composeMiddleware([mw], (input: unknown) => Effect.succeed(input));
    expect(await Effect.runPromise(withContext({ op: "ToolList" }, run(1)))).toBe(1);
    expect(await Effect.runPromise(run(2))).toBe(2);
    expect(acted).toBe(0);
    await Effect.runPromise(withContext({ op: "ToolRun" }, run(3)));
    expect(acted).toBe(1);
  });

  it("keeps the kind of what it wraps, so a guard stays outermost", () => {
    const pass: AnyMiddleware = (input, next) => next(input);
    const guard = tagInterceptor("guard", pass);
    expect(interceptorKind(forCommands("tool:run", guard))).toBe("guard");
  });

  it("stops what it guards, by every way to register a guard, and nothing else", async () => {
    const veto = () => ({ kind: "veto", reason: "no" }) as const;
    const ways: Record<string, (harness: Probe) => void> = {
      bag: (harness) => void harness.guard({ ToolRun: veto } as never),
      config: (harness) => void harness.fx.use(commandGuardMiddleware("ToolRun", veto)),
      "every command": (harness) => void harness.guard(veto),
    };
    for (const [way, register] of Object.entries(ways)) {
      const harness = await probe();
      register(harness);
      await expect(Effect.runPromise(harness.op("tool:run")), way).rejects.toThrow("vetoed");
      const other = Effect.runPromise(harness.op("tool:list"));
      if (way === "every command") await expect(other, way).rejects.toThrow("vetoed");
      else await expect(other, way).resolves.toBe("tool:list");
    }
  });

  it("leaves the order of the rest as it was", async () => {
    const harness = await probe();
    const order: string[] = [];
    const note = (name: string) => liftMiddleware(async (i, next) => (order.push(name), next(i)));
    harness.fx.use(note("use 1"));
    harness.fx.use(forCommands("tool:list", note("other command")));
    harness.hook({ onBeforeToolRun: () => void order.push("hook") } as never);
    harness.fx.use(note("use 2"));
    harness.fx.use(tagInterceptor("guard", forCommands("tool:run", note("guard"))));
    await Effect.runPromise(withCallMiddleware([note("call")], harness.op("tool:run")));
    expect(order).toEqual(["guard", "call", "use 1", "hook", "use 2"]);
  });

  it("hands a hook the ctx of its own operation, nested in one it doesn't act on", async () => {
    const harness = await probe();
    let ctx: InterceptorCtx | undefined;
    harness.hook({
      onBeforeToolRun: (_: unknown, c: InterceptorCtx) => void (ctx = c),
    } as never);
    await Effect.runPromise(harness.op("tool:list", () => harness.op("tool:run")));
    expect(ctx?.op).toBe("ToolRun");
    expect(ctx?.parentOpId).toMatch(/^tool:list/);
    expect(typeof ctx?.trace).toBe("function");
  });

  it("is listed for its own commands only", async () => {
    const harness = await probe();
    harness.fx.use((input, next) => next(input));
    for (const mw of hooksToMiddlewares({ onAfterToolRun: () => {} } as never)) harness.fx.use(mw);
    expect(harness.listInterceptors("tool:run")).toEqual(["transform", "transform"]);
    expect(harness.listInterceptors("tool:list")).toEqual(["transform"]);
  });

  it("takes only commands the registry knows, and types what they carry", () => {
    // @ts-expect-error -- a misspelled command
    forCommands("tool:rnu", (input: unknown, next: (i: unknown) => never) => next(input));
    // @ts-expect-error -- the tag is not the name
    forCommands("ToolRun", (input: unknown, next: (i: unknown) => never) => next(input));
    forCommands("tool:run", (input, next) => next(input.toUpperCase()));
    // @ts-expect-error -- tool:run carries a string
    forCommands("tool:run", (input, next) => next(input.toFixed()));
  });

  it("cannot be declared without a registry row", () => {
    class Misspelled extends Probe {
      readonly rnu = this.command({
        // @ts-expect-error -- no such command
        name: "tool:rnu",
        handler: () => Effect.void,
      });
    }
    expect(Misspelled).toBeDefined();
  });
});
