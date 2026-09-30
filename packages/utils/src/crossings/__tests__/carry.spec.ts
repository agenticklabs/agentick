import { Deferred, Effect, FiberRef } from "effect";
import { describe, expect, it } from "vitest";
import { fromPromise } from "../from-promise.js";
import type { Owner } from "../owner.js";
import { CurrentLabel, type Greeting, labelCarry, useCrossingsHarness } from "./harness.js";

const harness = useCrossingsHarness();

const label = FiberRef.get(CurrentLabel);

/** Crosses out to JavaScript and back in `depth` times, recording the context seen at every level. */
function hops(
  owner: Owner<Greeting, string>,
  depth: number,
  seen: string[],
): Effect.Effect<string> {
  const record = Effect.tap(label, (current) => Effect.sync(() => seen.push(current)));
  if (depth === 0) return record;
  return record.pipe(
    Effect.zipRight(
      fromPromise(
        (signal, context) =>
          owner.run(hops(owner, depth - 1, seen), {
            context,
            signal,
          }),
        labelCarry,
      ),
    ),
    Effect.orDie,
  );
}

describe("I11 context carry", () => {
  it("run and runResult restore the context in the new fiber", async () => {
    const owner = await harness.open({ carry: labelCarry });
    expect(await owner.run(label, { context: "op-1" })).toBe("op-1");
    expect(await owner.runResult(label, { context: "op-2" })).toEqual({ ok: true, value: "op-2" });
    expect(await owner.run(label)).toBe("none");
  });

  it("fork restores the context", async () => {
    const owner = await harness.open({ carry: labelCarry });
    const seen = Effect.runSync(Deferred.make<string>());
    owner.fork(
      Effect.flatMap(label, (current) => Deferred.succeed(seen, current)),
      {
        context: "op-f",
      },
    );
    expect(await Effect.runPromise(Deferred.await(seen))).toBe("op-f");
  });

  it("fromPromise hands the callback the fiber's context", async () => {
    const owner = await harness.open({ carry: labelCarry });
    const handed = await owner.run(
      fromPromise(async (_signal, context) => context, labelCarry),
      { context: "op-js" },
    );
    expect(handed).toBe("op-js");
  });

  it("out through fromPromise and back through run({ context }) arrives unchanged across nested hops", async () => {
    const owner = await harness.open({ carry: labelCarry });
    const seen: string[] = [];
    expect(await owner.run(hops(owner, 6, seen), { context: "op-nested" })).toBe("op-nested");
    expect(seen).toEqual(Array.from({ length: 7 }, () => "op-nested"));
  });

  it("interleaved hops each keep their own context", async () => {
    const owner = await harness.open({ carry: labelCarry });
    const runs = Array.from({ length: 20 }, async (_, i) => {
      const seen: string[] = [];
      const jittered = Effect.sleep(i % 3).pipe(Effect.zipRight(hops(owner, 1 + (i % 4), seen)));
      const final = await owner.run(jittered, { context: `op-${i}` });
      return [final, ...seen].every((current) => current === `op-${i}`);
    });
    expect(await Promise.all(runs)).toEqual(Array.from({ length: 20 }, () => true));
  });

  it("aborting the outer run reaches the inner run through the fromPromise signal", async () => {
    const owner = await harness.open({ carry: labelCarry });
    const controller = harness.leaks.controller();
    const innerInterrupted = Effect.runSync(Deferred.make<void>());
    const inner = Effect.never.pipe(
      Effect.onInterrupt(() => Deferred.succeed(innerInterrupted, undefined)),
    );
    const outer = fromPromise(
      (signal, context) => owner.run(inner, { context, signal }),
      labelCarry,
    );
    const pending = owner.run(outer, { context: "op-a", signal: controller.signal });
    await Effect.runPromise(Effect.sleep(1));
    controller.abort("stop");
    await pending.catch(() => {});
    expect(await Effect.runPromise(Deferred.isDone(innerInterrupted))).toBe(true);
  });
});
