import { getEventListeners } from "node:events";
import { Deferred, Effect, Exit, Fiber, FiberSet, Runtime, Scope, Stream } from "effect";
import { describe, expect, it } from "vitest";

/**
 * Characterizes the Effect 3.22 behaviors that made the kit avoid Effect's own adapters.
 * A failure here after an Effect upgrade means that behavior changed: revisit the kit.
 */

const runtime = Runtime.defaultRuntime;
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function settlesWithin<A>(ms: number, promise: Promise<A>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const settled = await Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    timeout,
  ]);
  clearTimeout(timer);
  return settled;
}

function interruptibleUntil<A>(deferred: Deferred.Deferred<void>, stream: Stream.Stream<A>) {
  const probe = { finalized: false };
  return {
    probe,
    stream: stream.pipe(
      Stream.ensuring(Effect.sync(() => (probe.finalized = true))),
      Stream.interruptWhenDeferred(deferred),
    ),
  };
}

describe("Stream.toAsyncIterableRuntime", () => {
  it("next() after the stream ended never settles", async () => {
    const iterator = Stream.toAsyncIterableRuntime(runtime)(Stream.make(1))[Symbol.asyncIterator]();
    await iterator.next();
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(await settlesWithin(50, iterator.next())).toBe(false);
  });

  it("next() after the stream failed never settles", async () => {
    const stream = Stream.concat(Stream.make(1), Stream.fail("boom"));
    const iterator = Stream.toAsyncIterableRuntime(runtime)(stream)[Symbol.asyncIterator]();
    await iterator.next();
    await expect(iterator.next()).rejects.toBe("boom");
    expect(await settlesWithin(50, iterator.next())).toBe(false);
  });

  it("an interrupted stream rejects next() with an InterruptedException", async () => {
    const iterator = Stream.toAsyncIterableRuntime(runtime)(Stream.fromEffect(Effect.interrupt))[
      Symbol.asyncIterator
    ]();
    const rejection = await iterator.next().catch((error: unknown) => error);
    expect(String(rejection)).toMatch(/InterruptedException/);
  });

  it("a fiber parked between elements is not reached by interruptWhenDeferred", async () => {
    const closed = Effect.runSync(Deferred.make<void>());
    const { probe, stream } = interruptibleUntil(closed, Stream.repeatEffect(Effect.succeed(1)));
    const iterator = Stream.toAsyncIterableRuntime(runtime)(stream)[Symbol.asyncIterator]();
    await iterator.next();
    Effect.runSync(Deferred.succeed(closed, undefined));
    await tick(20);
    expect(probe.finalized).toBe(false);
    await iterator.return?.();
  });
});

describe("Stream.interruptWhenDeferred", () => {
  it("does not end a synchronous upstream", async () => {
    const closed = Effect.runSync(Deferred.make<void>());
    const { probe, stream } = interruptibleUntil(closed, Stream.repeatEffect(Effect.succeed(1)));
    const iterator = Stream.toAsyncIterableRuntime(runtime)(stream)[Symbol.asyncIterator]();
    await iterator.next();
    Effect.runSync(Deferred.succeed(closed, undefined));
    let valuesAfterClose = 0;
    while (valuesAfterClose < 1_000 && !(await iterator.next()).done) valuesAfterClose++;
    expect(valuesAfterClose).toBe(1_000);
    expect(probe.finalized).toBe(false);
    await iterator.return?.();
  });

  it("does end an asynchronous upstream", async () => {
    const closed = Effect.runSync(Deferred.make<void>());
    const { probe, stream } = interruptibleUntil(
      closed,
      Stream.repeatEffect(Effect.as(Effect.sleep(1), 1)),
    );
    const iterator = Stream.toAsyncIterableRuntime(runtime)(stream)[Symbol.asyncIterator]();
    await iterator.next();
    Effect.runSync(Deferred.succeed(closed, undefined));
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(probe.finalized).toBe(true);
  });
});

describe("Stream.toReadableStreamRuntime", () => {
  it("starts at construction and pulls two elements ahead of reads (default highWaterMark 1)", async () => {
    let pulled = 0;
    const readable = Stream.toReadableStreamRuntime(runtime)(
      Stream.repeatEffect(Effect.sync(() => ++pulled)),
    );
    await tick(20);
    expect(pulled).toBe(2);
    const reader = readable.getReader();
    await reader.read();
    await tick(20);
    expect(pulled).toBe(3);
    await reader.cancel();
  });

  it("a fiber parked on a full queue is not reached by interruptWhenDeferred", async () => {
    const closed = Effect.runSync(Deferred.make<void>());
    const { probe, stream } = interruptibleUntil(closed, Stream.repeatEffect(Effect.succeed(1)));
    const reader = Stream.toReadableStreamRuntime(runtime)(stream).getReader();
    await reader.read();
    Effect.runSync(Deferred.succeed(closed, undefined));
    await tick(20);
    expect(probe.finalized).toBe(false);
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
  });
});

describe("Runtime.runPromiseExit with a signal", () => {
  it("leaves its abort listener on the signal after the run completes", async () => {
    const controller = new AbortController();
    await Runtime.runPromiseExit(runtime)(Effect.succeed(1), { signal: controller.signal });
    await Runtime.runPromiseExit(runtime)(
      Effect.promise(async () => 1),
      {
        signal: controller.signal,
      },
    );
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(2);
  });

  it("still starts the effect when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort("early");
    let started = false;
    const exit = await Runtime.runPromiseExit(runtime)(
      Effect.sync(() => (started = true)),
      {
        signal: controller.signal,
      },
    );
    expect(started).toBe(true);
    expect(Exit.isSuccess(exit)).toBe(true);
  });
});

describe("FiberSet", () => {
  it("run forks a daemon: interrupting the awaiter leaves the child running", async () => {
    const scope = Effect.runSync(Scope.make());
    const set = Effect.runSync(Scope.extend(FiberSet.make(), scope));
    let childInterrupted = false;
    const child = Effect.never.pipe(
      Effect.onInterrupt(() => Effect.sync(() => (childInterrupted = true))),
    );
    const awaiter = Effect.runFork(FiberSet.run(set, child).pipe(Effect.flatMap(Fiber.await)));
    await tick();
    await Effect.runPromise(Fiber.interrupt(awaiter));
    expect(childInterrupted).toBe(false);
    expect(Effect.runSync(FiberSet.size(set))).toBe(1);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(childInterrupted).toBe(true);
  });

  it("made first in a scope, its finalizer runs last: releases run while its fibers still live", async () => {
    const scope = Effect.runSync(Scope.make());
    const order: string[] = [];
    const set = Effect.runSync(Scope.extend(FiberSet.make(), scope));
    Effect.runSync(
      FiberSet.run(
        set,
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => order.push("fiber")))),
      ),
    );
    Effect.runSync(
      Scope.addFinalizer(
        scope,
        Effect.sync(() => order.push("release")),
      ),
    );
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(order).toEqual(["release", "fiber"]);
  });
});

describe("Scope finalizers", () => {
  it("a dying finalizer does not stop the others", async () => {
    const scope = Effect.runSync(Scope.make());
    const order: string[] = [];
    Effect.runSync(
      Scope.addFinalizer(
        scope,
        Effect.sync(() => order.push("first")),
      ),
    );
    Effect.runSync(Scope.addFinalizer(scope, Effect.die("dies")));
    Effect.runSync(
      Scope.addFinalizer(
        scope,
        Effect.sync(() => order.push("last")),
      ),
    );
    const exit = await Effect.runPromise(Effect.exit(Scope.close(scope, Exit.void)));
    expect(order).toEqual(["last", "first"]);
    expect(Exit.isFailure(exit)).toBe(true);
  });

  it("addFinalizer on a closed scope runs the finalizer at once", async () => {
    const scope = Effect.runSync(Scope.make());
    await Effect.runPromise(Scope.close(scope, Exit.void));
    let ran = false;
    Effect.runSync(
      Scope.addFinalizer(
        scope,
        Effect.sync(() => (ran = true)),
      ),
    );
    expect(ran).toBe(true);
  });

  it("an acquireRelease interrupted mid-acquire registers a release that a plain Scope.close from another fiber skips", async () => {
    const released = { plain: false, uninterruptible: false };
    for (const mode of ["plain", "uninterruptible"] as const) {
      const scope = Effect.runSync(Scope.make());
      const acquiring = Effect.runFork(
        Scope.extend(
          Effect.acquireRelease(Effect.sleep(5), () => Effect.sync(() => (released[mode] = true))),
          scope,
        ),
      );
      await tick(1);
      acquiring.unsafeInterruptAsFork(acquiring.id());
      await Effect.runPromise(Fiber.await(acquiring));
      const close = Scope.close(scope, Exit.void);
      await Effect.runPromise(
        Effect.exit(mode === "plain" ? close : Effect.uninterruptible(close)),
      );
    }
    expect(released).toEqual({ plain: false, uninterruptible: true });
  });
});

describe("error handlers and interruption", () => {
  it("catchAllCause does not run when the fiber is interrupted from outside", async () => {
    let handled = false;
    const fiber = Effect.runFork(
      Effect.never.pipe(Effect.catchAllCause(() => Effect.sync(() => (handled = true)))),
    );
    await tick();
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(handled).toBe(false);
  });
});

describe("Runtime.runSync(FiberSet.run(set, effect))", () => {
  it("runs the forked fiber to completion on the caller's stack: the child inherits the SyncScheduler", async () => {
    const set = await Effect.runPromise(
      Scope.make().pipe(Effect.flatMap((scope) => Scope.extend(FiberSet.make(), scope))),
    );
    let ticks = 0;
    const loop = Effect.forever(
      Effect.suspend(() => (++ticks < 100_000 ? Effect.void : Effect.interrupt)),
    );
    Runtime.runSync(runtime)(FiberSet.run(set, loop));
    expect(ticks).toBe(100_000);
  });

  it("Runtime.runFork returns after the fiber's first cooperative yield", async () => {
    let ticks = 0;
    const loop = Effect.forever(
      Effect.suspend(() => (++ticks < 100_000 ? Effect.void : Effect.interrupt)),
    );
    const fiber = Runtime.runFork(runtime)(loop);
    expect(ticks).toBeLessThan(100_000);
    await Effect.runPromise(Fiber.interrupt(fiber));
  });
});
