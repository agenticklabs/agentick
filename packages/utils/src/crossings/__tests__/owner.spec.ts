import {
  Cause,
  Data,
  Deferred,
  Effect,
  Layer,
  Logger,
  ManagedRuntime,
  Scope,
  Stream,
} from "effect";
import { describe, expect, it } from "vitest";
import { createLeakCheck } from "../../testing/leak-check.js";
import { Aborted, OwnerClosed, type OwnerFailure } from "../errors.js";
import { fromPromise } from "../from-promise.js";
import { createOwner } from "../owner.js";
import { Greeting, useCrossingsHarness, within } from "./harness.js";

class Typed extends Data.TaggedError("Typed")<{ readonly n: number }> {}

const harness = useCrossingsHarness();

const causeOf = (failure: OwnerFailure | undefined) =>
  failure && "cause" in failure ? failure.cause : undefined;

const neverUntilInterrupted = (onInterrupt: () => void) =>
  Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(onInterrupt)));

describe("I1 runtime: crossings run on the owner's runtime", () => {
  it("run, runResult, fork and acquire read a service from the owner's layer", async () => {
    const owner = await harness.open();
    expect(await owner.run(Greeting)).toBe("hello");
    expect(await owner.runResult(Greeting)).toEqual({ ok: true, value: "hello" });
    expect(await owner.acquire(Effect.acquireRelease(Greeting, () => Effect.void))).toBe("hello");
    const forked = Effect.runSync(Deferred.make<string>());
    owner.fork(Effect.flatMap(Greeting, (greeting) => Deferred.succeed(forked, greeting)));
    expect(await Effect.runPromise(Deferred.await(forked))).toBe("hello");
  });

  it("acquire's release runs with the owner's context", async () => {
    const owner = await harness.open();
    const released: string[] = [];
    await owner.acquire(
      Effect.acquireRelease(Effect.void, () =>
        Effect.flatMap(Greeting, (greeting) => Effect.sync(() => released.push(greeting))),
      ),
    );
    await owner.close();
    expect(released).toEqual(["hello"]);
  });
});

describe("I2 fidelity: outcomes cross the edge intact", () => {
  it("success resolves the same reference", async () => {
    const owner = await harness.open();
    const value = { payload: 1 };
    expect(await owner.run(Effect.succeed(value))).toBe(value);
    expect(await owner.runResult(Effect.succeed(value))).toEqual({ ok: true, value });
  });

  it("a typed failure rejects with the same object, instanceof intact", async () => {
    const owner = await harness.open();
    const error = new Typed({ n: 1 });
    const rejection = await owner.run(Effect.fail(error)).catch((e: unknown) => e);
    expect(rejection).toBe(error);
    expect(rejection).toBeInstanceOf(Typed);
    const result = await owner.runResult(Effect.fail(error));
    expect(!result.ok && "error" in result && result.error).toBe(error);
  });

  it("an Error defect rejects as itself; a non-Error defect is wrapped with it as cause", async () => {
    const owner = await harness.open();
    const defect = new TypeError("d");
    await expect(owner.run(Effect.die(defect))).rejects.toBe(defect);
    const wrapped = await owner.run(Effect.die(42)).catch((e: unknown) => e);
    expect(wrapped).toBeInstanceOf(Error);
    expect((wrapped as Error).cause).toBe(42);
    expect(await owner.runResult(Effect.die(42))).toMatchObject({ ok: false, defect: 42 });
  });

  it("a parallel Cause rejects with the first typed failure", async () => {
    const owner = await harness.open();
    const first = new Typed({ n: 1 });
    const cause = Cause.parallel(Cause.fail(first), Cause.fail(new Typed({ n: 2 })));
    const rejection = await owner.run(Effect.failCause(cause)).catch((e: unknown) => e);
    expect(rejection).toBe(first);
    const result = await owner.runResult(Effect.failCause(cause));
    expect(!result.ok && "error" in result && result.error).toBe(first);
  });

  it("runResult carries the full Cause: every parallel failure, and a defect", async () => {
    const owner = await harness.open();
    const first = new Typed({ n: 1 });
    const second = new Typed({ n: 2 });
    const failed = await owner.runResult(
      Effect.failCause(Cause.parallel(Cause.fail(first), Cause.fail(second))),
    );
    expect(!failed.ok && "cause" in failed && [...Cause.failures(failed.cause)]).toEqual([
      first,
      second,
    ]);
    const died = await owner.runResult(Effect.die("d"));
    expect(!died.ok && "cause" in died && [...Cause.defects(died.cause)]).toEqual(["d"]);
  });

  it("runResult reports interruption by close as a value", async () => {
    const owner = await harness.open();
    const pending = owner.runResult(Effect.never);
    await owner.close();
    const result = await pending;
    expect(!result.ok && "interrupted" in result && result.reason).toBeInstanceOf(OwnerClosed);
  });
});

describe("I3 no orphans", () => {
  it("close interrupts every forked fiber", async () => {
    const owner = await harness.open();
    let interrupted = 0;
    for (let i = 0; i < 25; i++) owner.fork(neverUntilInterrupted(() => interrupted++));
    await Effect.runPromise(Effect.yieldNow());
    expect(harness.leaks.liveFibers().length).toBeGreaterThanOrEqual(25);
    await owner.close();
    expect(interrupted).toBe(25);
    expect(harness.leaks.liveFibers()).toEqual([]);
  });

  it("an interrupted fork is not a failure", async () => {
    const owner = await harness.open();
    owner.fork(Effect.never);
    await owner.close();
    expect(harness.failures).toEqual([]);
  });
});

describe("I4 close runs once", () => {
  it.each([1, 2, 50])(
    "%i concurrent close() calls close once; whenClosed() follows each release, once, in reverse",
    async (callers) => {
      const owner = await harness.open();
      const released: string[] = [];
      owner.defer(() => void released.push("a"));
      await owner.acquire(
        Effect.acquireRelease(Effect.void, () => Effect.sync(() => released.push("b"))),
      );
      owner.defer(async () => {
        await Promise.resolve();
        released.push("c");
      });
      const closes = Array.from({ length: callers }, () => owner.close());
      expect(owner.state).toBe("closing");
      await closes[0];
      expect(owner.state).toBe("closed");
      await Promise.all([...closes, owner.whenClosed(), owner.close()]);
      expect(owner.state).toBe("closed");
      expect(released).toEqual(["c", "b", "a"]);
    },
  );

  it("a throwing release reaches onFailure and later releases still run; close resolves", async () => {
    const owner = await harness.open();
    const released: string[] = [];
    const boom = new Error("boom");
    owner.defer(() => void released.push("first"));
    owner.defer(() => {
      throw boom;
    });
    owner.defer(async () => Promise.reject(new Error("async boom")));
    await owner.acquire(
      Effect.acquireRelease(Effect.void, () => Effect.die(new Error("release died"))),
    );
    await owner.close();
    expect(released).toEqual(["first"]);
    expect(harness.failures.map((f) => f.kind)).toEqual(["release", "release", "release"]);
    expect(harness.failures.map((f) => (causeOf(f) as Error).message).sort()).toEqual(
      ["async boom", "boom", "release died"].sort(),
    );
  });

  it("owned work stops before releases run", async () => {
    const owner = await harness.open();
    const order: string[] = [];
    owner.defer(() => void order.push("release"));
    owner.fork(neverUntilInterrupted(() => order.push("fork interrupted")));
    const running = owner.run(neverUntilInterrupted(() => order.push("run interrupted")));
    await Effect.runPromise(Effect.yieldNow());
    await owner.close();
    await running.catch(() => {});
    expect(order.at(-1)).toBe("release");
    expect(order).toHaveLength(3);
  });
});

describe("I5 after close", () => {
  it("run, runResult and acquire reject OwnerClosed; fork throws it; defer runs at once", async () => {
    const owner = await harness.open();
    await owner.close();
    await expect(owner.run(Effect.void)).rejects.toBeInstanceOf(OwnerClosed);
    await expect(owner.runResult(Effect.void)).rejects.toBeInstanceOf(OwnerClosed);
    await expect(owner.acquire(Effect.void)).rejects.toBeInstanceOf(OwnerClosed);
    expect(() => owner.fork(Effect.void)).toThrow(OwnerClosed);
    let ran = false;
    owner.defer(() => {
      ran = true;
    });
    expect(ran).toBe(true);
  });

  it("while closing, new work is refused and a defer still runs", async () => {
    const owner = await harness.open();
    const closing = owner.close();
    await expect(owner.run(Effect.void)).rejects.toBeInstanceOf(OwnerClosed);
    expect(() => owner.fork(Effect.void)).toThrow(OwnerClosed);
    let ran = false;
    owner.defer(() => {
      ran = true;
    });
    await closing;
    expect(ran).toBe(true);
  });
});

describe("I6 close interrupts in-flight runs", () => {
  it("a never-resolving run rejects OwnerClosed promptly", async () => {
    const owner = await harness.open();
    const pending = owner.run(Effect.never);
    const closing = owner.close();
    await expect(within(500, pending)).rejects.toBeInstanceOf(OwnerClosed);
    await closing;
  });

  it("an acquire in flight at close finishes acquiring, rejects OwnerClosed, and is still released", async () => {
    const owner = await harness.open();
    const released: string[] = [];
    const started = Effect.runSync(Deferred.make<void>());
    const acquired = owner.acquire(
      Effect.acquireRelease(
        Deferred.succeed(started, undefined).pipe(Effect.zipRight(Effect.sleep(5))),
        () => Effect.sync(() => released.push("r")),
      ),
    );
    await Effect.runPromise(Deferred.await(started));
    await owner.close();
    await expect(acquired).rejects.toBeInstanceOf(OwnerClosed);
    expect(released).toEqual(["r"]);
  });
});

describe("I7 abort ↔ interrupt", () => {
  it("aborting run's signal interrupts the effect and rejects Aborted with the reason", async () => {
    const owner = await harness.open();
    const controller = harness.leaks.controller();
    let interrupted = false;
    const pending = owner.run(
      neverUntilInterrupted(() => {
        interrupted = true;
      }),
      { signal: controller.signal },
    );
    await Effect.runPromise(Effect.yieldNow());
    controller.abort("stop");
    const rejection = await within(500, pending).catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(Aborted);
    expect((rejection as Aborted).reason).toBe("stop");
    expect(interrupted).toBe(true);
  });

  it("runResult reports an abort as a value", async () => {
    const owner = await harness.open();
    const controller = harness.leaks.controller();
    const pending = owner.runResult(Effect.never, { signal: controller.signal });
    controller.abort("r");
    const result = await pending;
    expect(!result.ok && "interrupted" in result && result.reason).toBeInstanceOf(Aborted);
  });

  it("an already-aborted signal rejects without starting the effect", async () => {
    const owner = await harness.open();
    const controller = harness.leaks.controller();
    controller.abort("early");
    let started = false;
    const rejection = await owner
      .run(
        Effect.sync(() => (started = true)),
        { signal: controller.signal },
      )
      .catch((e: unknown) => e);
    expect(rejection).toBeInstanceOf(Aborted);
    expect((rejection as Aborted).reason).toBe("early");
    expect(started).toBe(false);
  });

  it("a completed run leaves no listener on the caller's signal", async () => {
    const owner = await harness.open();
    const controller = harness.leaks.controller();
    for (let i = 0; i < 3; i++) await owner.run(Effect.succeed(i), { signal: controller.signal });
    await owner.run(Effect.fail(1), { signal: controller.signal }).catch(() => {});
  });

  it("interrupting a fromPromise effect aborts its signal", async () => {
    const owner = await harness.open();
    let seen: AbortSignal | undefined;
    const pending = owner.run(
      fromPromise((signal) => {
        seen = signal;
        return new Promise<never>((_, reject) => signal.addEventListener("abort", reject));
      }),
    );
    await Effect.runPromise(Effect.yieldNow());
    expect(seen?.aborted).toBe(false);
    await owner.close();
    await expect(pending).rejects.toBeInstanceOf(OwnerClosed);
    expect(seen?.aborted).toBe(true);
  });

  it("fromPromise keeps the rejection's identity as the typed failure", async () => {
    const owner = await harness.open();
    const error = new Error("js");
    await expect(owner.run(fromPromise(() => Promise.reject(error)))).rejects.toBe(error);
    expect(await owner.run(fromPromise(async () => 7))).toBe(7);
  });
});

describe("onFailure", () => {
  it("a forked failure is reported once, with its cause", async () => {
    const owner = await harness.open();
    const error = new Typed({ n: 3 });
    const done = Effect.runSync(Deferred.make<void>());
    owner.fork(Effect.fail(error).pipe(Effect.ensuring(Deferred.succeed(done, undefined))));
    await Effect.runPromise(Deferred.await(done));
    await owner.close();
    expect(harness.failures).toHaveLength(1);
    const [failure] = harness.failures;
    expect(failure?.kind).toBe("fork");
    expect(Cause.failures(causeOf(failure) as Cause.Cause<Typed>)).toContainEqual(error);
  });

  it("a forked failure is reported with the fork's label", async () => {
    const owner = await harness.open();
    await owner.fork(Effect.fail(new Typed({ n: 4 })), { label: "fan-out" }).whenDone();
    await owner.close();
    expect(harness.failures).toMatchObject([{ kind: "fork", label: "fan-out" }]);
  });

  it("a fork that interrupts itself is not reported", async () => {
    const owner = await harness.open();
    owner.fork(Effect.interrupt);
    await Effect.runPromise(Effect.sleep(1));
    await owner.close();
    expect(harness.failures).toEqual([]);
  });

  it("without onFailure, failures reach the owner layer's logger at error level, never unhandled", async () => {
    const logged: Array<{ level: string; message: unknown; cause: Cause.Cause<unknown> }> = [];
    const logger = Logger.make(({ logLevel, message, cause }) =>
      logged.push({
        level: logLevel.label,
        message,
        cause,
      }),
    );
    const leaks = createLeakCheck();
    const owner = await createOwner({
      layer: Layer.merge(leaks.layer, Logger.replace(Logger.defaultLogger, logger)),
    });
    owner.fork(Effect.die("forked defect"));
    owner.defer(() => {
      throw new Error("release failed");
    });
    await Effect.runPromise(Effect.sleep(1));
    await owner.close();
    await leaks.assertNoLeaks();
    expect(logged.map((entry) => entry.level)).toEqual(["ERROR", "ERROR"]);
    const [fork, release] = logged;
    expect(fork?.message).toEqual(["Owner fork failure"]);
    expect([...Cause.defects(fork!.cause)]).toEqual(["forked defect"]);
    expect(release?.message).toEqual(["Owner release failure", new Error("release failed")]);
  });

  it("an onFailure that throws is logged, and close still resolves", async () => {
    const leaks = createLeakCheck();
    const owner = await createOwner({
      layer: Layer.merge(leaks.layer, Logger.replace(Logger.defaultLogger, Logger.none)),
      onFailure: () => {
        throw new Error("hook bug");
      },
    });
    owner.defer(() => {
      throw new Error("release failed");
    });
    await owner.close();
    await leaks.assertNoLeaks();
  });
});

describe("createOwner", () => {
  it("a failing layer rejects createOwner and releases what the layer acquired", async () => {
    const leaks = createLeakCheck();
    const released: string[] = [];
    const resource = Layer.scopedDiscard(
      Effect.acquireRelease(Effect.void, () => Effect.sync(() => released.push("resource"))),
    );
    const failing = Layer.effectDiscard(Effect.die(new Error("layer failed"))).pipe(
      Layer.provide(resource),
    );
    await expect(createOwner({ layer: Layer.merge(leaks.layer, failing) })).rejects.toThrow(
      "layer failed",
    );
    expect(released).toEqual(["resource"]);
    await leaks.assertNoLeaks();
  });

  it("Owner is AsyncDisposable", async () => {
    let escaped: { state: string } | undefined;
    {
      await using owner = await createOwner();
      escaped = owner;
    }
    expect(escaped.state).toBe("closed");
  });
});

const CAP = 20_000_000;

/** Cooperative and CPU-bound: never suspends asynchronously; the cap only keeps a regression from hanging the suite. */
function spin(probe: { ticks: number }) {
  return Effect.forever(
    Effect.suspend(() => (++probe.ticks < CAP ? Effect.void : Effect.interrupt)),
  );
}

describe("I12 progress: fork and run return control to the caller", () => {
  it("fork of an infinite cooperative loop returns at once, and close stops it", async () => {
    const owner = await harness.open();
    const probe = { ticks: 0 };
    owner.fork(spin(probe));
    expect(probe.ticks).toBeLessThan(CAP);
    await new Promise((resolve) => setImmediate(resolve));
    expect(probe.ticks).toBeLessThan(CAP);
    await within(1_000, owner.close());
    const stopped = probe.ticks;
    await new Promise((resolve) => setImmediate(resolve));
    expect(probe.ticks).toBe(stopped);
  });

  it("run of a CPU-bound loop returns a pending promise, and the event loop turns before it settles", async () => {
    const owner = await harness.open();
    const probe = { ticks: 0 };
    let immediateFired = false;
    setImmediate(() => (immediateFired = true));
    const pending = owner.run(spin(probe));
    expect(probe.ticks).toBeLessThan(CAP);
    await new Promise((resolve) => setImmediate(resolve));
    expect(immediateFired).toBe(true);
    await owner.close();
    await expect(pending).rejects.toBeInstanceOf(OwnerClosed);
  });
});

describe("I13 re-entrancy: teardown that waits on teardown never deadlocks", () => {
  it("a release that cancels a reader with a pending read", async () => {
    const owner = await harness.open();
    const reader = owner.readable(Stream.never).getReader();
    const pending = reader.read().catch((e: unknown) => e);
    await Effect.runPromise(Effect.yieldNow());
    owner.defer(() => reader.cancel());
    await within(1_000, owner.close());
    expect(await pending).toBeInstanceOf(OwnerClosed);
  });

  it("cancelling a reader the close already errored is not a release failure", async () => {
    const owner = await harness.open();
    const reader = owner.readable(Stream.never).getReader();
    void reader.read().catch(() => {});
    owner.defer(() => reader.cancel());
    await owner.close();
    expect(harness.failures).toEqual([]);
  });

  it("a release that returns an iterator with a pending next()", async () => {
    const owner = await harness.open();
    const iterator = owner.iterate(Stream.never)[Symbol.asyncIterator]();
    const pending = iterator.next().catch((e: unknown) => e);
    await Effect.runPromise(Effect.yieldNow());
    owner.defer(async () => {
      await iterator.return!();
    });
    await within(1_000, owner.close());
    expect(await pending).toBeInstanceOf(OwnerClosed);
  });

  it("a release that awaits close()", async () => {
    const owner = await harness.open();
    let awaited = false;
    owner.defer(async () => {
      await owner.close();
      awaited = true;
    });
    await within(1_000, owner.close());
    expect(awaited).toBe(true);
  });

  it("a forked fiber's finalizer that awaits close() through JavaScript", async () => {
    const owner = await harness.open();
    owner.fork(
      Effect.never.pipe(Effect.onInterrupt(() => Effect.orDie(fromPromise(() => owner.close())))),
    );
    await Effect.runPromise(Effect.yieldNow());
    await within(1_000, owner.close());
  });

  it("whenClosed() waits for the end from outside, without starting a close", async () => {
    const owner = await harness.open();
    const order: string[] = [];
    const closed = owner.whenClosed().then(() => order.push("whenClosed"));
    await Effect.runPromise(Effect.sleep(5));
    expect(owner.state).toBe("open");
    owner.defer(async () => {
      await Effect.runPromise(Effect.sleep(5));
      order.push("released");
    });
    void owner.close();
    await within(1_000, closed);
    expect(order).toEqual(["released", "whenClosed"]);
    expect(owner.state).toBe("closed");
    await within(100, owner.whenClosed());
  });
});

/** A release's type forbids a failure; untyped or cast code produces one anyway. */
const failingUntyped = (error: unknown) => Effect.fail(error) as Effect.Effect<never>;

describe("I14 release fidelity: every release failure is reported exactly once", () => {
  it("a typed Effect.fail, a defect, a sync throw and an async rejection each reach onFailure once", async () => {
    const owner = await harness.open();
    const typed = new Typed({ n: 9 });
    const defect = new Error("release died");
    const thrown = new Error("thrown");
    const rejected = new Error("rejected");
    await owner.acquire(Effect.acquireRelease(Effect.void, () => failingUntyped(typed)));
    await owner.acquire(Effect.acquireRelease(Effect.void, () => Effect.die(defect)));
    owner.defer(() => {
      throw thrown;
    });
    owner.defer(() => Promise.reject(rejected));
    await owner.close();
    expect(harness.failures.every((failure) => failure.kind === "release")).toBe(true);
    const reported = harness.failures.map(causeOf);
    expect(reported).toHaveLength(4);
    expect(new Set(reported)).toEqual(new Set([typed, defect, thrown, rejected]));
  });

  it("without onFailure, a typed release failure reaches the owner's logger", async () => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    const leaks = createLeakCheck();
    const owner = await createOwner({
      layer: Layer.merge(leaks.layer, Logger.replace(Logger.defaultLogger, logger)),
    });
    const typed = new Typed({ n: 1 });
    await owner.acquire(Effect.acquireRelease(Effect.void, () => failingUntyped(typed)));
    await owner.close();
    await leaks.assertNoLeaks();
    expect(logged).toEqual([["Owner release failure", typed]]);
  });
});

describe("I15 JavaScript quiescence: close waits for interrupted callbacks to settle", () => {
  it.each(["resolve", "reject"] as const)(
    "a fromPromise callback that %ss 30ms after its signal aborts has settled when close resolves",
    async (settleWith) => {
      const owner = await harness.open();
      const probe = { abortedAt: 0, settledAt: 0 };
      const callback = (signal: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          signal.addEventListener("abort", () => {
            probe.abortedAt = performance.now();
            setTimeout(() => {
              probe.settledAt = performance.now();
              if (settleWith === "resolve") resolve();
              else reject(new Error("late"));
            }, 30);
          });
        });
      const running = owner.run(fromPromise(callback)).catch(() => {});
      owner.fork(fromPromise(callback));
      await Effect.runPromise(Effect.yieldNow());
      await within(1_000, owner.close());
      expect(probe.abortedAt).toBeGreaterThan(0);
      expect(probe.settledAt).toBeGreaterThanOrEqual(probe.abortedAt + 25);
      await running;
    },
  );
});

describe("I15 JavaScript quiescence: a callback that ignores its signal", () => {
  const ignoresSignal = () => new Promise<void>(() => {});

  it("close resolves after the grace period and reports the unsettled callbacks once", async () => {
    const owner = await harness.open({ gracePeriodMs: 30 });
    owner.fork(fromPromise(ignoresSignal));
    owner.fork(fromPromise(ignoresSignal));
    await Effect.runPromise(Effect.yieldNow());
    const started = performance.now();
    await within(500, owner.close());
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
    expect(harness.failures).toEqual([{ kind: "unsettled", callbacks: 2 }]);
  });

  it("a callback that settles inside the grace period is not reported", async () => {
    const owner = await harness.open({ gracePeriodMs: 200 });
    owner.fork(
      fromPromise(
        (signal) =>
          new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => setTimeout(resolve, 20)),
          ),
      ),
    );
    await Effect.runPromise(Effect.yieldNow());
    await within(500, owner.close());
    expect(harness.failures).toEqual([]);
  });

  it("gracePeriodMs: Infinity holds close open until the callback settles", async () => {
    const owner = await harness.open({ gracePeriodMs: Infinity });
    let settle = () => {};
    owner.fork(fromPromise(() => new Promise<void>((resolve) => (settle = resolve))));
    await Effect.runPromise(Effect.yieldNow());
    let closed = false;
    const closing = owner.close().then(() => (closed = true));
    await Effect.runPromise(Effect.sleep(20));
    expect(closed).toBe(false);
    settle();
    await within(500, closing);
    expect(harness.failures).toEqual([]);
  });
});

describe("I16 close latency: owned fibers tear down in parallel", () => {
  it("5 fibers with a 100ms teardown each close in about 100ms, not 500ms", async () => {
    const owner = await harness.open();
    const teardown = Effect.never.pipe(Effect.onInterrupt(() => Effect.sleep(100)));
    for (let i = 0; i < 5; i++) owner.fork(teardown);
    await Effect.runPromise(Effect.yieldNow());
    const started = performance.now();
    await owner.close();
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("errors are never mutated", () => {
  it("a shared error instance failing in parallel comes back untouched, run after run", async () => {
    const owner = await harness.open();
    const shared = new Typed({ n: 1 });
    const parallel = Effect.failCause(
      Cause.parallel(Cause.fail(shared), Cause.fail(new Typed({ n: 2 }))),
    );
    for (let i = 0; i < 2; i++) {
      await expect(owner.run(parallel)).rejects.toBe(shared);
      expect(Object.hasOwn(shared, "cause")).toBe(false);
    }
  });
});

describe("the close path runs on the owner's runtime", () => {
  it("a finalizer added straight to a scope logs through the owner's logger", async () => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    const leaks = createLeakCheck();
    const owner = await createOwner({
      layer: Layer.merge(leaks.layer, Logger.replace(Logger.defaultLogger, logger)),
    });
    await owner.acquire(
      Effect.flatMap(Effect.scope, (scope) => Scope.addFinalizer(scope, Effect.log("released"))),
    );
    await owner.close();
    await leaks.assertNoLeaks();
    expect(logged).toEqual([["released"]]);
  });
});

describe("fork returns a handle", () => {
  it("whenDone() resolves with the outcome as a Result", async () => {
    const owner = await harness.open();
    const error = new Typed({ n: 4 });
    expect(await owner.fork(Effect.succeed(1)).whenDone()).toEqual({ ok: true, value: 1 });
    expect(await owner.fork(Effect.fail(error)).whenDone()).toMatchObject({ ok: false, error });
    expect(harness.failures).toHaveLength(1);
  });

  it("interrupt() interrupts that fiber alone, resolves after its teardown, and reports Aborted", async () => {
    const owner = await harness.open();
    let tornDown = false;
    const other = owner.fork(Effect.never);
    const forked = owner.fork(
      Effect.never.pipe(
        Effect.onInterrupt(() => Effect.sleep(10).pipe(Effect.tap(() => (tornDown = true)))),
      ),
    );
    await Effect.runPromise(Effect.yieldNow());
    await within(1_000, forked.interrupt());
    expect(tornDown).toBe(true);
    const result = await forked.whenDone();
    expect(!result.ok && "interrupted" in result && result.reason).toBeInstanceOf(Aborted);
    await owner.close();
    const closed = await other.whenDone();
    expect(!closed.ok && "interrupted" in closed && closed.reason).toBeInstanceOf(OwnerClosed);
    expect(harness.failures).toEqual([]);
  });

  it("interrupt() after the fiber finished resolves at once", async () => {
    const owner = await harness.open();
    const forked = owner.fork(Effect.succeed(1));
    await forked.whenDone();
    await within(100, forked.interrupt());
  });
});

describe("createOwner({ runtime }): owners sharing one runtime", () => {
  it("each owner closes its own work; the shared runtime is never disposed", async () => {
    const released: string[] = [];
    const layer = Layer.scopedDiscard(
      Effect.acquireRelease(Effect.void, () => Effect.sync(() => released.push("runtime"))),
    ).pipe(Layer.merge(Layer.succeed(Greeting, "shared")));
    const managed = ManagedRuntime.make(Layer.merge(harness.leaks.layer, layer));
    const runtime = await managed.runtime();
    const first = createOwner({ runtime });
    const second = createOwner({ runtime });
    const pending = first.run(Effect.never);
    await first.close();
    await expect(pending).rejects.toBeInstanceOf(OwnerClosed);
    expect(await second.run(Greeting)).toBe("shared");
    await second.close();
    expect(released).toEqual([]);
    await managed.dispose();
    expect(released).toEqual(["runtime"]);
  });
});

describe("Effect's own scheduler and timers, which fc.scheduler cannot see", () => {
  it("fork and run return before their effect starts: no user code runs on the caller's stack", async () => {
    const owner = await harness.open();
    const started: string[] = [];
    const forked = owner.fork(Effect.sync(() => started.push("fork")));
    const ran = owner.run(Effect.sync(() => started.push("run")));
    expect(started).toEqual([]);
    await forked.whenDone();
    await ran;
    expect(started).toEqual(["fork", "run"]);
  });

  it("a run of Effect.sleep resolves after the sleep, within a bound", async () => {
    const owner = await harness.open();
    const started = performance.now();
    expect(await within(500, owner.run(Effect.sleep(20).pipe(Effect.as("slept"))))).toBe("slept");
    expect(performance.now() - started).toBeGreaterThanOrEqual(15);
  });

  it("close interrupts sleeping runs and forks within a bound and clears their timers", async () => {
    const owner = await harness.open();
    const sleeping = owner.run(Effect.sleep(60_000));
    owner.fork(Effect.forever(Effect.sleep(1)));
    await Effect.runPromise(Effect.sleep(5));
    await within(500, owner.close());
    await expect(sleeping).rejects.toBeInstanceOf(OwnerClosed);
  });

  it("a run yielding 10,000 times lets the event loop turn before it settles", async () => {
    const owner = await harness.open();
    let immediateFired = false;
    setImmediate(() => (immediateFired = true));
    const yields = Effect.forEach(Array.from({ length: 10_000 }), () => Effect.yieldNow(), {
      discard: true,
    });
    await owner.run(yields.pipe(Effect.tap(() => expect(immediateFired).toBe(true))));
  });
});
