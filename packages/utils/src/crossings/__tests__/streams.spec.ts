import { Chunk, Data, Deferred, Effect, FiberRef, Stream } from "effect";
import { describe, expect, it } from "vitest";
import { OwnerClosed } from "../errors.js";
import { CurrentLabel, Greeting, labelCarry, useCrossingsHarness, within } from "./harness.js";

class Boom extends Data.TaggedError("Boom")<{}> {}

const harness = useCrossingsHarness();

const tick = () => new Promise((resolve) => setImmediate(resolve));

function finalized<A, E>(stream: Stream.Stream<A, E>) {
  const probe = { finalized: 0 };
  return {
    probe,
    stream: stream.pipe(Stream.ensuring(Effect.sync(() => probe.finalized++))),
  };
}

function counting() {
  const probe = { pulled: 0 };
  return { probe, stream: Stream.repeatEffect(Effect.sync(() => ++probe.pulled)) };
}

function countingChunks(size: number) {
  const probe = { pulled: 0 };
  const chunk = Effect.sync(() => Chunk.makeBy(size, () => ++probe.pulled));
  return { probe, stream: Stream.repeatEffectChunk(chunk) };
}

describe("I1 runtime: streams run on the owner's runtime", () => {
  it("iterate and readable read a service from the owner's layer", async () => {
    const owner = await harness.open();
    const values: string[] = [];
    for await (const value of owner.iterate(Stream.fromEffect(Greeting))) values.push(value);
    const reader = owner.readable(Stream.fromEffect(Greeting)).getReader();
    values.push((await reader.read()).value as string);
    expect(values).toEqual(["hello", "hello"]);
    expect((await reader.read()).done).toBe(true);
  });
});

describe("I8 iterate", () => {
  it("break interrupts a synchronous infinite upstream and runs its finalizer before return() resolves", async () => {
    const owner = await harness.open();
    const { probe, stream } = finalized(Stream.repeatEffect(Effect.succeed(1)));
    let seen = 0;
    await within(
      500,
      (async () => {
        for await (const _ of owner.iterate(stream)) if (++seen === 3) break;
      })(),
    );
    expect(seen).toBe(3);
    expect(probe.finalized).toBe(1);
  });

  it("no value after return(), and next() stays done", async () => {
    const owner = await harness.open();
    const iterator = owner.iterate(Stream.iterate(0, (n) => n + 1))[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: 0 });
    await iterator.return?.();
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it("return() during a pending next() settles that next() as done", async () => {
    const owner = await harness.open();
    const { probe, stream } = finalized(Stream.never);
    const iterator = owner.iterate(stream)[Symbol.asyncIterator]();
    const pending = iterator.next();
    await tick();
    await within(500, iterator.return!());
    expect(await within(500, pending)).toEqual({ done: true, value: undefined });
    expect(probe.finalized).toBe(1);
  });

  it("a stream failure throws its typed error once from next(), then done", async () => {
    const owner = await harness.open();
    const error = new Boom();
    const { probe, stream } = finalized(Stream.concat(Stream.make(1), Stream.fail(error)));
    const iterator = owner.iterate(stream)[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    await expect(iterator.next()).rejects.toBe(error);
    expect(await within(500, iterator.next())).toEqual({ done: true, value: undefined });
    expect(probe.finalized).toBe(1);
  });

  it("a stream defect throws an Error once, then done", async () => {
    const owner = await harness.open();
    const iterator = owner.iterate(Stream.die("raw"))[Symbol.asyncIterator]();
    const thrown = await iterator.next().catch((e: unknown) => e);
    expect((thrown as Error).cause).toBe("raw");
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it("next() after the end stays done", async () => {
    const owner = await harness.open();
    const iterator = owner.iterate(Stream.make(1))[Symbol.asyncIterator]();
    await iterator.next();
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(await within(500, iterator.next())).toEqual({ done: true, value: undefined });
  });

  it("each iteration of the iterable is an independent run of the stream", async () => {
    const owner = await harness.open();
    const iterable = owner.iterate(Stream.make(1, 2));
    const collect = async () => {
      const values: number[] = [];
      for await (const value of iterable) values.push(value);
      return values;
    };
    expect(await Promise.all([collect(), collect()])).toEqual([
      [1, 2],
      [1, 2],
    ]);
  });

  it("close ends an iterator waiting in next() with OwnerClosed and runs the upstream finalizer", async () => {
    const owner = await harness.open();
    const { probe, stream } = finalized(Stream.never);
    const iterator = owner.iterate(stream)[Symbol.asyncIterator]();
    const pending = iterator.next();
    await tick();
    await owner.close();
    await expect(within(500, pending)).rejects.toBeInstanceOf(OwnerClosed);
    expect(probe.finalized).toBe(1);
  });

  it("close releases an abandoned iterator's upstream, leaving no fiber; buffered elements are dropped for OwnerClosed", async () => {
    const owner = await harness.open();
    const { probe, stream } = finalized(Stream.make(1, 2, 3).pipe(Stream.forever));
    const iterator = owner.iterate(stream)[Symbol.asyncIterator]();
    await iterator.next();
    await owner.close();
    expect(probe.finalized).toBe(1);
    expect(harness.leaks.liveFibers()).toEqual([]);
    await expect(iterator.next()).rejects.toBeInstanceOf(OwnerClosed);
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it("I5: after close, a new iterator throws OwnerClosed and never starts the stream", async () => {
    const owner = await harness.open();
    await owner.close();
    let started = false;
    const values: unknown[] = [];
    const stream = Stream.fromEffect(Effect.sync(() => (started = true)));
    const consuming = (async () => {
      for await (const value of owner.iterate(stream)) values.push(value);
    })();
    await expect(consuming).rejects.toBeInstanceOf(OwnerClosed);
    expect(values).toEqual([]);
    expect(started).toBe(false);
  });
});

describe("I9 readable: backpressure is exact at Effect-chunk granularity", () => {
  it("single-element chunks: zero elements pulled beyond demand", async () => {
    const owner = await harness.open();
    const { probe, stream } = counting();
    const reader = owner.readable(stream).getReader();
    await tick();
    expect(probe.pulled).toBe(0);
    for (let reads = 1; reads <= 3; reads++) {
      await reader.read();
      await tick();
      expect(probe.pulled).toBe(reads);
    }
    await reader.cancel();
  });

  it("multi-element chunks: at most the rest of one chunk beyond demand", async () => {
    const owner = await harness.open();
    const { probe, stream } = countingChunks(4);
    const reader = owner.readable(stream).getReader();
    await tick();
    expect(probe.pulled).toBe(0);
    const pulledAfter: number[] = [];
    for (let reads = 1; reads <= 9; reads++) {
      await reader.read();
      await tick();
      pulledAfter.push(probe.pulled);
      expect(probe.pulled - reads).toBeLessThanOrEqual(3);
    }
    expect(pulledAfter).toEqual([4, 4, 4, 4, 8, 8, 8, 8, 12]);
    await reader.cancel();
  });

  it("iterate has the same bound", async () => {
    const owner = await harness.open();
    const { probe, stream } = countingChunks(3);
    const iterator = owner.iterate(stream)[Symbol.asyncIterator]();
    await iterator.next();
    await tick();
    expect(probe.pulled).toBe(3);
    await iterator.return!();
  });

  it("cancel() interrupts upstream and runs its finalizer before resolving", async () => {
    const owner = await harness.open();
    const { probe, stream } = finalized(Stream.repeatEffect(Effect.succeed(1)));
    const reader = owner.readable(stream).getReader();
    await reader.read();
    await within(500, reader.cancel());
    expect(probe.finalized).toBe(1);
  });

  it("cancel() during a pending read interrupts the in-flight pull", async () => {
    const owner = await harness.open();
    const interrupted = Effect.runSync(Deferred.make<void>());
    const stream = Stream.fromEffect(
      Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
    );
    const reader = owner.readable(stream).getReader();
    const pending = reader.read();
    await tick();
    await within(500, reader.cancel());
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(await Effect.runPromise(Deferred.isDone(interrupted))).toBe(true);
  });

  it("a stream failure errors the readable with the typed error", async () => {
    const owner = await harness.open();
    const error = new Boom();
    const reader = owner.readable(Stream.fail(error)).getReader();
    await expect(reader.read()).rejects.toBe(error);
  });

  it("close errors the readable with OwnerClosed and runs the upstream finalizer", async () => {
    const owner = await harness.open();
    const { probe, stream } = finalized(Stream.never);
    const reader = owner.readable(stream).getReader();
    const pending = reader.read();
    await tick();
    await owner.close();
    await expect(within(500, pending)).rejects.toBeInstanceOf(OwnerClosed);
    expect(probe.finalized).toBe(1);
  });

  it("after close, a new readable errors with OwnerClosed", async () => {
    const owner = await harness.open();
    await owner.close();
    const reader = owner.readable(Stream.make(1)).getReader();
    await expect(reader.read()).rejects.toBeInstanceOf(OwnerClosed);
  });
});

describe("large chunks", () => {
  const SIZE = 300_000;
  const big = () => finalized(Stream.fromChunk(Chunk.makeBy(SIZE, (i) => i)));

  it("a 300,000-element chunk streams through iterate, then the stream is finished", async () => {
    const owner = await harness.open();
    const { probe, stream } = big();
    const iterator = owner.iterate(stream)[Symbol.asyncIterator]();
    let count = 0;
    for (let result = await iterator.next(); !result.done; result = await iterator.next()) {
      if (result.value !== count) throw new Error(`out of order at ${count}`);
      count++;
    }
    expect(count).toBe(SIZE);
    expect(probe.finalized).toBe(1);
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });

  it("a 300,000-element chunk streams through readable, then the stream is finished", async () => {
    const owner = await harness.open();
    const { probe, stream } = big();
    const reader = owner.readable(stream).getReader();
    let count = 0;
    for (let result = await reader.read(); !result.done; result = await reader.read()) count++;
    expect(count).toBe(SIZE);
    expect(probe.finalized).toBe(1);
  });
});

describe("owner close is distinguishable from the end of the stream", () => {
  it("a pending next() rejects OwnerClosed once, then done; a natural end stays done", async () => {
    const owner = await harness.open();
    const ended = owner.iterate(Stream.make(1))[Symbol.asyncIterator]();
    await ended.next();
    expect(await ended.next()).toEqual({ done: true, value: undefined });
    const iterator = owner.iterate(Stream.never)[Symbol.asyncIterator]();
    const pending = iterator.next();
    await tick();
    await owner.close();
    await expect(within(500, pending)).rejects.toBeInstanceOf(OwnerClosed);
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(await ended.next()).toEqual({ done: true, value: undefined });
  });

  it("a for-await loop over an owner's stream throws OwnerClosed at close", async () => {
    const owner = await harness.open();
    const seen: number[] = [];
    const consuming = (async () => {
      for await (const n of owner.iterate(Stream.concat(Stream.make(1), Stream.never)))
        seen.push(n);
    })();
    await tick();
    await owner.close();
    await expect(within(500, consuming)).rejects.toBeInstanceOf(OwnerClosed);
    expect(seen).toEqual([1]);
  });
});

describe("iterate and readable carry context", () => {
  it("every pull runs with the carried context", async () => {
    const owner = await harness.open({ carry: labelCarry });
    const labels = Stream.repeatEffect(FiberRef.get(CurrentLabel)).pipe(Stream.take(3));
    const seen: string[] = [];
    for await (const label of owner.iterate(labels, { context: "op-s" })) seen.push(label);
    const reader = owner.readable(labels, { context: "op-r" }).getReader();
    for (let result = await reader.read(); !result.done; result = await reader.read()) {
      seen.push(result.value);
    }
    expect(seen).toEqual(["op-s", "op-s", "op-s", "op-r", "op-r", "op-r"]);
  });
});
