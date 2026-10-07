/**
 * Harness protocol bridges — the stateless Effect→JS boundary helpers every
 * concrete harness surface uses to project its Effect-canonical operation bodies
 * onto the Promise / AsyncStream shapes application code consumes.
 *
 * A NEUTRAL leaf module so both
 * {@link BaseHarness} and `command-runner.ts` can import them without a cycle
 * (the runner produces the public command faces, which are exactly these
 * projections). Neither function touches harness state — they are pure bridges
 * over a caller-supplied Effect.
 */

import { Effect, type Fiber, ManagedRuntime, Option, Queue, Runtime } from "effect";
import { unwrapExit } from "@agentick/utils/effect";
import { Aborted, type Owner } from "@agentick/utils/crossings";
import type { AsyncStream } from "@agentick/spec";

/**
 * Run an operation-bearing Effect to a Promise, normalizing the Exit.
 *
 * Concrete harness protocol surfaces (e.g. `CompilerProtocol`,
 * `ToolExecutorProtocol`) keep Promise-typed return shapes for
 * ergonomic application code. This helper closes the gap: the typed
 * `SubstrateError` / `OperationOutcomeError` / body-`E` value at the
 * head of the failure cause becomes the Promise's rejection reason.
 *
 * Defects (interrupts, unhandled throws) reject with a normal `Error`
 * carrying `Cause.pretty(cause)`.
 *
 * Optionally runs on a caller-provided `ManagedRuntime` instead of
 * the default runtime — this is how the app-/node-scoped telemetry runtime
 * gets its tracer onto the substrate's `Effect.withSpan` annotations. When
 * `runtime` is omitted the behavior is identical to before (default runtime),
 * so every existing call site is unaffected.
 */
export async function runHarnessProtocol<R>(
  eff: Effect.Effect<R, unknown, never>,
  runtime?: ManagedRuntime.ManagedRuntime<never, never>,
): Promise<R> {
  const exit = await (runtime ? runtime.runPromiseExit(eff) : Effect.runPromiseExit(eff));
  return unwrapExit(exit) as R;
}

/**
 * Run an operation-bearing Effect to a Promise **on a CAPTURED FIBER
 * RUNTIME** — the trunk-preserving sibling of {@link runHarnessProtocol}.
 *
 * `runHarnessProtocol`'s default path (`Effect.runPromiseExit`) starts a ROOT
 * fiber that inherits no FiberRef, so an operation run through it becomes an
 * orphaned root: no `parentOpId`, no ambient `RuntimeContext`, and every seam
 * it feeds (a resource resolver, a prompt `render`) sees an identity-free ctx.
 * A `Runtime.Runtime<never>` captured IN-FIBER (`yield* Effect.runtime()`
 * inside an operation body) carries that fiber's FiberRefs, so an Effect run on
 * it inherits the enclosing operation's trunk — its ops nest and its ctx
 * derivations see the real identity.
 *
 * This is the same mechanism `ctx.run` uses (see `deriveOps`); the difference
 * is what gets run: `ctx.run` mints an ad-hoc op around a plain callback, this
 * runs an ALREADY-BUILT operation Effect — a harness's `.fx` twin — from a
 * Promise-shaped boundary that sits inside the op (an SDK request handler).
 *
 * The Exit is normalized exactly as in {@link runHarnessProtocol}, so the
 * rejection reason is the body's own typed error and error identity survives
 * the crossing (`instanceof` / `_tag` checks downstream still hold).
 */
export async function runHarnessProtocolOn<R>(
  runtime: Runtime.Runtime<never>,
  eff: Effect.Effect<R, unknown, never>,
): Promise<R> {
  const exit = await Runtime.runPromiseExit(runtime)(eff);
  return unwrapExit(exit) as R;
}

/**
 * Bridge a streaming operation's Effect-canonical form to the JS
 * {@link AsyncStream} facade — the streaming sibling of
 * {@link runHarnessProtocol}, and the singular concept behind EVERY
 * streaming edge.
 *
 * The canonical form is a **sink-fold**: `build(sink)` returns the Effect
 * that drives the work once, invoking `sink(item)` per emitted item and
 * succeeding with the final `Result`. In-process Effect callers compose
 * that Effect directly (one fiber, no bridge). This helper adds the
 * JS-shaped projection on top: it runs the Effect as one of `owner`'s runs,
 * tees items into a bounded queue (real backpressure — a lagging iterator
 * consumer pauses the upstream via `Queue.offer`), and exposes both an
 * `AsyncIterable<Item>` and a `result` Promise reading the same run.
 *
 * `result` and iteration observe ONE run. The iterator throws a real
 * provider failure (matching async-iterable ecosystem semantics) but
 * completes cleanly on cancellation — `options.isCancellation`
 * distinguishes the two (an abort always completes cleanly, dropping chunks
 * already buffered; the owner's close throws `OwnerClosed`). `abort`
 * interrupts the run; `onAbort` runs first for edge-specific bookkeeping.
 * `onStart` hands the running fiber to the edge.
 */
export function runHarnessStream<Item, Result>(
  owner: Owner,
  build: (sink: (item: Item) => Effect.Effect<void>) => Effect.Effect<Result, unknown, never>,
  options?: {
    readonly queueCapacity?: number;
    readonly isCancellation?: (cause: unknown) => boolean;
    readonly onStart?: (fiber: Fiber.RuntimeFiber<Result, unknown>) => void;
    readonly onAbort?: (reason: string) => void;
  },
): AsyncStream<Item, Result> {
  const isCancellation = options?.isCancellation ?? ((): boolean => false);
  const endsCleanly = (error: unknown): boolean =>
    error instanceof Aborted || isCancellation(error);
  const queue = Effect.runSync(Queue.bounded<Option.Option<Item>>(options?.queueCapacity ?? 16));
  const sink = (item: Item): Effect.Effect<void> =>
    Queue.offer(queue, Option.some(item)).pipe(Effect.asVoid);
  // The end marker is offered interruptibly, so a close can't hang on a full queue nobody drains.
  const drive = Effect.exit(build(sink)).pipe(
    Effect.tap(() => Queue.offer(queue, Option.none())),
    Effect.flatMap((exit) => exit),
    Effect.onInterrupt(() => Queue.shutdown(queue)),
  );
  const aborting = new AbortController();
  const result = owner.run(
    Effect.withFiberRuntime<Result, unknown>((fiber) => {
      options?.onStart?.(fiber);
      return drive;
    }),
    { signal: aborting.signal },
  );
  // The caller may never await `.result`; don't let Node flag it.
  result.catch(() => {});
  const failure = result.then(
    () => undefined,
    (error: unknown) => ({ error }),
  );

  return {
    result,
    abort: (reason) => {
      options?.onAbort?.(reason ?? "aborted");
      aborting.abort(reason);
    },
    [Symbol.asyncIterator](): AsyncIterator<Item> {
      return {
        next: async (): Promise<IteratorResult<Item>> => {
          const item = await owner.run(Queue.take(queue)).catch(() => Option.none<Item>());
          if (Option.isSome(item)) return { value: item.value, done: false };
          const ended = await failure;
          if (ended !== undefined && !endsCleanly(ended.error)) throw ended.error;
          return { value: undefined as unknown as Item, done: true };
        },
        return: async (): Promise<IteratorResult<Item>> => {
          aborting.abort();
          await failure;
          return { value: undefined as unknown as Item, done: true };
        },
      };
    },
  };
}
