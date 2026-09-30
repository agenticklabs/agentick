import { Cause, Chunk, Data, Effect, Fiber, FiberRef, Option, Stream } from "effect";
import * as fc from "fast-check";
import { assert, expect, it } from "vitest";
import { createLeakCheck, type LeakCheck } from "../../testing/leak-check.js";
import { Aborted, OwnerClosed, type OwnerFailure } from "../errors.js";
import { fromPromise } from "../from-promise.js";
import { createOwner, type Owner } from "../owner.js";
import { CurrentLabel, labelCarry, useCrossingsHarness, within } from "./harness.js";

const RUNS = Number(process.env.CROSSINGS_RUNS ?? 1_000);

useCrossingsHarness();

class Planned extends Data.TaggedError("Planned")<{ readonly id: number }> {}
class PlannedDefect extends Error {}

type Settlement =
  | { readonly status: "resolved"; readonly value: unknown }
  | { readonly status: "rejected"; readonly error: unknown };

interface Model {
  closing: boolean;
}

interface Real {
  readonly owner: Owner<never, string>;
  readonly scheduler: fc.Scheduler;
  readonly leaks: LeakCheck;
  readonly failures: OwnerFailure[];
  readonly obligations: Array<() => void>;
  readonly pending: Array<Promise<unknown>>;
  readonly closes: Array<Promise<void>>;
  readonly released: number[];
  readonly liveFibersAtRelease: number[];
  readonly defersWhileOpen: number[];
  readonly throwingDefers: Set<number>;
  readonly acquired: Set<number>;
  readonly failedForks: Set<number>;
  readonly quietForks: Set<number>;
  nextId: number;
  clock: number;
  closeRequestedAt: number | undefined;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function gate(real: Real) {
  return fromPromise(() => real.scheduler.schedule(Promise.resolve()));
}

function track(real: Real, promise: Promise<unknown>) {
  const settled = promise.then(
    (value): Settlement => ({ status: "resolved", value }),
    (error: unknown): Settlement => ({ status: "rejected", error }),
  );
  const record = { at: Number.POSITIVE_INFINITY, settlement: undefined as Settlement | undefined };
  real.pending.push(
    settled.then((settlement) => {
      record.at = real.clock++;
      record.settlement = settlement;
    }),
  );
  return record;
}

function closedBefore(real: Real, at: number) {
  return real.closeRequestedAt !== undefined && real.closeRequestedAt < at;
}

function expectRejection(settlement: Settlement | undefined, type: new (...args: any[]) => Error) {
  assert.strictEqual(settlement?.status, "rejected");
  assert.instanceOf(settlement?.status === "rejected" && settlement.error, type);
}

type Kind = "ok" | "fail" | "defect" | "never";

class RunCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly kind: Kind) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const id = real.nextId++;
    const outcome = {
      ok: Effect.succeed(id),
      fail: Effect.fail(new Planned({ id })),
      defect: Effect.die(new PlannedDefect(String(id))),
      never: Effect.never,
    }[this.kind];
    const refusedAtStart = model.closing;
    const record = track(real, real.owner.run(gate(real).pipe(Effect.zipRight(outcome))));
    real.obligations.push(() => {
      const { settlement } = record;
      if (refusedAtStart || this.kind === "never") return expectRejection(settlement, OwnerClosed);
      if (settlement?.status === "rejected" && settlement.error instanceof OwnerClosed) {
        assert.isTrue(closedBefore(real, record.at));
        return;
      }
      if (this.kind === "ok") assert.deepEqual(settlement, { status: "resolved", value: id });
      if (this.kind === "fail") expectRejection(settlement, Planned);
      if (this.kind === "defect") expectRejection(settlement, PlannedDefect);
    });
  }
  toString = () => `Run(${this.kind})`;
}

class SignalledRunCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly abort: "before" | "during" | "never") {}
  check = () => true;
  async run(model: Model, real: Real) {
    const id = real.nextId++;
    const reason = `reason-${id}`;
    const controller = real.leaks.controller();
    let started = false;
    if (this.abort === "before") controller.abort(reason);
    if (this.abort === "during") {
      void real.scheduler.schedule(Promise.resolve()).then(() => controller.abort(reason));
    }
    const refusedAtStart = model.closing;
    const body = this.abort === "never" ? gate(real).pipe(Effect.as(id)) : Effect.never;
    const effect = Effect.sync(() => (started = true)).pipe(Effect.zipRight(body));
    const record = track(real, real.owner.run(effect, { signal: controller.signal }));
    real.obligations.push(() => {
      const { settlement } = record;
      if (refusedAtStart) return expectRejection(settlement, OwnerClosed);
      if (this.abort === "before") {
        expectRejection(settlement, Aborted);
        assert.isFalse(started);
        return;
      }
      const error = settlement?.status === "rejected" ? settlement.error : undefined;
      if (this.abort === "never" && error === undefined) {
        assert.deepEqual(settlement, { status: "resolved", value: id });
      } else if (error instanceof Aborted) {
        assert.strictEqual(error.reason, reason);
      } else {
        expectRejection(settlement, OwnerClosed);
      }
    });
  }
  toString = () => `RunSignalled(abort ${this.abort})`;
}

class ForkCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly kind: "ok" | "fail" | "never") {}
  check = () => true;
  async run(model: Model, real: Real) {
    const id = real.nextId++;
    const outcome = {
      ok: Effect.void,
      fail: Effect.suspend(() => {
        real.failedForks.add(id);
        return Effect.fail(new Planned({ id }));
      }),
      never: Effect.never,
    }[this.kind];
    if (this.kind !== "fail") real.quietForks.add(id);
    const fork = () => real.owner.fork(gate(real).pipe(Effect.zipRight(outcome)));
    if (model.closing) assert.throws(fork, OwnerClosed);
    else fork();
  }
  toString = () => `Fork(${this.kind})`;
}

type Release = "ok" | "throwing" | "awaits-close" | "cancels-reader" | "returns-iterator";

/** Every release records itself, and the fibers alive beside the closing fiber that runs it; the re-entrant ones then wait on the owner's own teardown. */
class DeferCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly release: Release) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const id = real.nextId++;
    if (this.release === "throwing") real.throwingDefers.add(id);
    const closedAlready = real.owner.state === "closed";
    const reentry = this.reentry(real);
    real.owner.defer(() => {
      real.released.push(id);
      const closer = Option.getOrUndefined(Fiber.getCurrentFiber());
      if (closer) {
        real.liveFibersAtRelease.push(real.leaks.liveFibers().filter((f) => f !== closer).length);
      }
      if (this.release === "throwing") throw new Error(`release ${id}`);
      return reentry();
    });
    if (!model.closing) real.defersWhileOpen.push(id);
    if (closedAlready) assert.include(real.released, id);
  }
  private reentry(real: Real): () => Promise<void> {
    const pendingStream = Stream.repeatEffect(gate(real));
    if (this.release === "cancels-reader") {
      const reader = real.owner.readable(pendingStream).getReader();
      void reader.read().catch(() => {});
      return () => reader.cancel();
    }
    if (this.release === "returns-iterator") {
      const iterator = real.owner.iterate(pendingStream)[Symbol.asyncIterator]();
      void iterator.next().catch(() => {});
      return async () => void (await iterator.return!());
    }
    if (this.release === "awaits-close") return () => real.owner.close();
    return async () => {};
  }
  toString = () => `Defer(${this.release})`;
}

class AcquireCommand implements fc.AsyncCommand<Model, Real> {
  check = () => true;
  async run(model: Model, real: Real) {
    const id = real.nextId++;
    const refusedAtStart = model.closing;
    const acquire = gate(real).pipe(Effect.tap(() => Effect.sync(() => real.acquired.add(id))));
    const release = Effect.sync(() => real.released.push(id));
    const record = track(real, real.owner.acquire(Effect.acquireRelease(acquire, () => release)));
    real.obligations.push(() => {
      if (refusedAtStart) return expectRejection(record.settlement, OwnerClosed);
      if (record.settlement?.status === "resolved") assert.isTrue(real.acquired.has(id));
      else expectRejection(record.settlement, OwnerClosed);
    });
  }
  toString = () => "Acquire";
}

type Via = "iterate" | "readable";

async function consume(
  owner: Real["owner"],
  via: Via,
  stream: Stream.Stream<number, unknown>,
  received: number[],
  stopAt: number,
) {
  if (via === "iterate") {
    for await (const value of owner.iterate(stream)) {
      received.push(value);
      if (received.length === stopAt) break;
    }
    return;
  }
  const reader = owner.readable(stream).getReader();
  for (;;) {
    const result = await reader.read();
    if (result.done) return;
    received.push(result.value);
    if (received.length === stopAt) return reader.cancel();
  }
}

/** Resolved, or `OwnerClosed` once close was requested before it settled: owner close is never a silent end. */
function expectEndedOrClosed(
  real: Real,
  record: ReturnType<typeof track>,
  refusedAtStart: boolean,
) {
  if (refusedAtStart) return expectRejection(record.settlement, OwnerClosed);
  if (record.settlement?.status === "resolved") return;
  expectRejection(record.settlement, OwnerClosed);
  assert.isTrue(closedBefore(real, record.at));
}

class ConsumeCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly via: Via,
    readonly length: number,
    readonly stopAt: number,
  ) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const probe = { produced: 0, finalized: 0 };
    const element = gate(real).pipe(Effect.zipRight(Effect.sync(() => probe.produced++)));
    const stream = Stream.repeatEffect(element).pipe(
      Stream.take(this.length),
      Stream.ensuring(Effect.sync(() => probe.finalized++)),
    );
    const received: number[] = [];
    const refusedAtStart = model.closing;
    const atSettle = { produced: 0, finalized: 0 };
    const consumed = consume(real.owner, this.via, stream, received, this.stopAt).then(() => {
      atSettle.produced = probe.produced;
      atSettle.finalized = probe.finalized;
    });
    const record = track(real, consumed);
    real.obligations.push(() => {
      expectEndedOrClosed(real, record, refusedAtStart);
      assert.deepEqual(received, [...received.keys()]);
      const expected = Math.min(this.length, this.stopAt);
      if (refusedAtStart) assert.deepEqual(received, []);
      else if (!closedBefore(real, record.at)) {
        assert.strictEqual(received.length, expected);
        assert.deepEqual(atSettle, { produced: received.length, finalized: 1 });
      }
      assert.isAtMost(received.length, expected);
      assert.isAtMost(probe.produced, received.length + 1);
      assert.isAtMost(probe.finalized, 1);
      if (probe.produced > 0) assert.strictEqual(probe.finalized, 1);
    });
  }
  toString = () =>
    `${this.via === "iterate" ? "Iterate" : "Readable"}(length ${this.length}, stop at ${this.stopAt})`;
}

const BIG = Chunk.makeBy(300_000, (i) => i);

/** One 300,000-element chunk behind a gate: the consumer takes a prefix, and the chunk is never spread onto the stack. */
class BigChunkCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly via: Via,
    readonly stopAt: number,
  ) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const probe = { finalized: 0 };
    const stream = Stream.fromEffect(gate(real)).pipe(
      Stream.flatMap(() => Stream.fromChunk(BIG)),
      Stream.ensuring(Effect.sync(() => probe.finalized++)),
    );
    const received: number[] = [];
    const refusedAtStart = model.closing;
    const record = track(real, consume(real.owner, this.via, stream, received, this.stopAt));
    real.obligations.push(() => {
      expectEndedOrClosed(real, record, refusedAtStart);
      assert.deepEqual(received, [...received.keys()]);
      if (record.settlement?.status === "resolved") {
        assert.strictEqual(received.length, this.stopAt);
        assert.strictEqual(probe.finalized, 1);
      }
      assert.isAtMost(probe.finalized, 1);
    });
  }
  toString = () => `BigChunk(${this.via}, stop at ${this.stopAt})`;
}

/** Effect's own timers, which `fc.scheduler` cannot see: real sleeps, bounded by close. */
class SleepCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly via: "run" | "fork",
    readonly ms: number,
  ) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const id = real.nextId++;
    const sleep = Effect.sleep(this.ms).pipe(Effect.as(id));
    if (this.via === "fork") {
      real.quietForks.add(id);
      if (model.closing) assert.throws(() => real.owner.fork(sleep), OwnerClosed);
      else real.owner.fork(sleep);
      return;
    }
    const refusedAtStart = model.closing;
    const record = track(real, real.owner.run(sleep));
    real.obligations.push(() => {
      if (refusedAtStart) return expectRejection(record.settlement, OwnerClosed);
      if (record.settlement?.status === "resolved") {
        return assert.strictEqual(record.settlement.value, id);
      }
      expectRejection(record.settlement, OwnerClosed);
      assert.isTrue(closedBefore(real, record.at));
    });
  }
  toString = () => `Sleep(${this.via}, ${this.ms}ms)`;
}

class HopCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly depth: number) {}
  check = () => true;
  async run(model: Model, real: Real) {
    const context = `op-${real.nextId++}`;
    const seen: string[] = [];
    const refusedAtStart = model.closing;
    const hop = (depth: number): Effect.Effect<string, unknown> => {
      const record = Effect.tap(FiberRef.get(CurrentLabel), (label) =>
        Effect.sync(() => seen.push(label)),
      );
      if (depth === 0) return record;
      const back = fromPromise(
        (signal, carried) =>
          real.owner.run(hop(depth - 1), {
            context: carried,
            signal,
          }),
        labelCarry,
      );
      return record.pipe(Effect.zipRight(gate(real)), Effect.zipRight(back));
    };
    const record = track(real, real.owner.run(hop(this.depth), { context }));
    real.obligations.push(() => {
      assert.isTrue(seen.every((label) => label === context));
      if (refusedAtStart) return expectRejection(record.settlement, OwnerClosed);
      if (record.settlement?.status === "resolved") {
        assert.strictEqual(record.settlement.value, context);
        assert.strictEqual(seen.length, this.depth + 1);
      } else {
        expectRejection(record.settlement, OwnerClosed);
        assert.isTrue(closedBefore(real, record.at));
      }
    });
  }
  toString = () => `Hop(depth ${this.depth})`;
}

class AdvanceCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly steps: number) {}
  check = () => true;
  async run(_model: Model, real: Real) {
    for (let i = 0; i < this.steps && real.scheduler.count() > 0; i++) {
      await real.scheduler.waitNext(1);
      await tick();
    }
  }
  toString = () => `Advance(${this.steps})`;
}

class CloseCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly callers: number) {}
  check = () => true;
  async run(model: Model, real: Real) {
    real.closeRequestedAt ??= real.clock++;
    model.closing = true;
    for (let i = 0; i < this.callers; i++) real.closes.push(real.owner.close());
    assert.notStrictEqual(real.owner.state, "open");
  }
  toString = () => (this.callers === 1 ? "Close" : `CloseConcurrently(${this.callers})`);
}

const weighted = <T>(weight: number, arbitrary: fc.Arbitrary<T>) => ({
  arbitrary,
  weight,
});

const commandArbitrary = fc.commands(
  [
    fc.oneof(
      weighted(
        4,
        fc.constantFrom<Kind>("ok", "fail", "defect", "never").map((kind) => new RunCommand(kind)),
      ),
      weighted(
        3,
        fc.constantFrom("before", "during", "never").map((abort) => new SignalledRunCommand(abort)),
      ),
      weighted(
        3,
        fc.constantFrom("ok", "fail", "never").map((kind) => new ForkCommand(kind)),
      ),
      weighted(
        4,
        fc
          .constantFrom<Release>(
            "ok",
            "throwing",
            "awaits-close",
            "cancels-reader",
            "returns-iterator",
          )
          .map((release) => new DeferCommand(release)),
      ),
      weighted(3, fc.constant(new AcquireCommand())),
      weighted(
        4,
        fc
          .tuple(
            fc.constantFrom<Via>("iterate", "readable"),
            fc.integer({ min: 0, max: 5 }),
            fc.integer({ min: 1, max: 6 }),
          )
          .map(([via, length, stopAt]) => new ConsumeCommand(via, length, stopAt)),
      ),
      weighted(
        2,
        fc
          .tuple(fc.constantFrom<Via>("iterate", "readable"), fc.integer({ min: 1, max: 6 }))
          .map(([via, stopAt]) => new BigChunkCommand(via, stopAt)),
      ),
      weighted(
        2,
        fc
          .tuple(fc.constantFrom("run", "fork"), fc.integer({ min: 0, max: 3 }))
          .map(([via, ms]) => new SleepCommand(via, ms)),
      ),
      weighted(
        4,
        fc.integer({ min: 0, max: 4 }).map((depth) => new HopCommand(depth)),
      ),
      weighted(
        6,
        fc.integer({ min: 1, max: 4 }).map((steps) => new AdvanceCommand(steps)),
      ),
      weighted(
        1,
        fc.integer({ min: 1, max: 8 }).map((callers) => new CloseCommand(callers)),
      ),
    ),
  ],
  {
    maxCommands: 40,
    size: "large",
  },
);

async function openReal(scheduler: fc.Scheduler): Promise<Real> {
  const leaks = createLeakCheck();
  const failures: OwnerFailure[] = [];
  const owner = await createOwner({
    layer: leaks.layer,
    onFailure: (failure) => failures.push(failure),
    carry: labelCarry,
  });
  return {
    owner,
    scheduler,
    leaks,
    failures,
    obligations: [],
    pending: [],
    closes: [],
    released: [],
    liveFibersAtRelease: [],
    defersWhileOpen: [],
    throwingDefers: new Set(),
    acquired: new Set(),
    failedForks: new Set(),
    quietForks: new Set(),
    nextId: 0,
    clock: 0,
    closeRequestedAt: undefined,
  };
}

/** Effect resumes fibers on its own scheduler, so tasks appear only after a real tick. */
async function drain(scheduler: fc.Scheduler) {
  do {
    await scheduler.waitIdle();
    await tick();
  } while (scheduler.count() > 0);
}

async function closeAndCheck(real: Real, drainFirst: boolean) {
  if (drainFirst) await drain(real.scheduler);
  real.closeRequestedAt ??= real.clock++;
  real.closes.push(real.owner.close());
  await within(
    10_000,
    real.scheduler.waitFor(Promise.all([...real.closes, real.owner.whenClosed()])),
  );
  expect(real.owner.state).toBe("closed");
  await real.scheduler.waitIdle();
  await tick();
  await Promise.all(real.pending);
  for (const obligation of real.obligations) obligation();

  expect(real.liveFibersAtRelease.every((live) => live === 0)).toBe(true);
  const releasedOnce = new Set(real.released);
  expect(releasedOnce.size).toBe(real.released.length);
  const deferOrder = real.released.filter((id) => real.defersWhileOpen.includes(id));
  expect(deferOrder).toEqual([...real.defersWhileOpen].reverse());
  for (const id of real.acquired) expect(releasedOnce).toContain(id);

  const releaseFailures = real.failures.filter((failure) => failure.kind === "release");
  expect(releaseFailures).toHaveLength(real.throwingDefers.size);
  const reportedForks = real.failures
    .filter((failure) => failure.kind === "fork")
    .map((failure) => {
      const planned = [...Cause.failures(failure.cause as Cause.Cause<Planned>)];
      expect(planned).toHaveLength(1);
      return planned[0]?.id;
    });
  expect(reportedForks.sort()).toEqual([...real.failedForks].sort());
  for (const id of reportedForks) expect(real.quietForks.has(id)).toBe(false);

  await real.leaks.assertNoLeaks();
}

it(`owner matches the model over random command sequences and schedules (${RUNS} runs)`, async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      commandArbitrary,
      fc.boolean(),
      async (scheduler, commands, drainFirst) => {
        const real = await openReal(scheduler);
        await fc.asyncModelRun(
          () => ({
            model: { closing: false },
            real,
          }),
          commands,
        );
        await closeAndCheck(real, drainFirst);
      },
    ),
    { numRuns: RUNS },
  );
}, 600_000);
