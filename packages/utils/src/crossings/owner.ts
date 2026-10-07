import {
  Cause,
  Effect,
  Exit,
  Fiber,
  FiberId,
  FiberSet,
  Layer,
  ManagedRuntime,
  Runtime,
  Scope,
  type Stream,
} from "effect";
import type { Carry } from "./carry.js";
import { iterableOf, readableOf, StreamCursor, type CursorHost } from "./cursor.js";
import { Aborted, OwnerClosed, type OwnerFailure } from "./errors.js";
import { CurrentInFlight, InFlight } from "./in-flight.js";
import { settle, toResult, type Result } from "./outcome.js";

/** `context` is restored in the new fiber through the owner's carry; with no carry (`C = never`) it can't be passed. */
export interface ForkOptions<C = never> {
  readonly context?: C;
}

export interface DetachOptions<C = never> extends ForkOptions<C> {
  /** Names this fork in its failure report. */
  readonly label?: string;
}

export interface RunOptions<C = never> extends ForkOptions<C> {
  readonly signal?: AbortSignal;
}

/** One forked fiber. */
export interface Forked<A, E> {
  /** Interrupts this fiber alone; resolves once it has torn down. Its result is then interrupted by `Aborted`. */
  interrupt(): Promise<void>;
  whenDone(): Promise<Result<A, E>>;
}

export interface Owner<R = never, C = never> {
  /** Effect → Promise on this owner's runtime. Aborting `signal` interrupts the run. */
  run<A, E>(effect: Effect.Effect<A, E, R>, options?: RunOptions<C>): Promise<A>;
  /** `run` with the outcome as a value, so typed failures stay typed. */
  runResult<A, E>(effect: Effect.Effect<A, E, R>, options?: RunOptions<C>): Promise<Result<A, E>>;
  /** Background work held by this owner. Throws `OwnerClosed` after close. A failure is reported to `onFailure`. */
  fork<A, E>(effect: Effect.Effect<A, E, R>, options?: DetachOptions<C>): Forked<A, E>;
  /** Acquire a resource into this owner: released when the owner closes, in reverse order. */
  acquire<A, E>(effect: Effect.Effect<A, E, R | Scope.Scope>): Promise<A>;
  /** Register a release to run on close. Runs immediately if already closed. */
  defer(release: () => void | Promise<void>): void;
  /** Stream → AsyncIterable. `break` / `return()` interrupts upstream. The owner's close throws `OwnerClosed` from `next()`. */
  iterate<A, E>(stream: Stream.Stream<A, E, R>, options?: ForkOptions<C>): AsyncIterable<A>;
  /** Stream → ReadableStream. `cancel()` interrupts upstream; pulls only on demand. The owner's close errors it with `OwnerClosed`. */
  readable<A, E>(stream: Stream.Stream<A, E, R>, options?: ForkOptions<C>): ReadableStream<A>;
  /**
   * Interrupt owned work, wait for its JavaScript callbacks to settle, run releases in reverse, dispose an owned runtime. Once.
   * Called while already closing, it resolves at once: the caller may be part of that close. `whenClosed()` waits from anywhere.
   */
  close(): Promise<void>;
  /** Resolves when the owner is closed. Never starts a close. */
  whenClosed(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  readonly state: "open" | "closing" | "closed";
}

interface OwnerOptions<C> {
  /** Forked failures, failed releases and unsettled callbacks. Without it they go to the runtime's logger at error level. */
  readonly onFailure?: (failure: OwnerFailure) => void;
  /** How long close waits for interrupted `fromPromise` callbacks before reporting them `unsettled` and moving on. `Infinity` waits for them. */
  readonly gracePeriodMs?: number;
  readonly carry?: Carry<C>;
}

export interface LayerOwnerOptions<R, C> extends OwnerOptions<C> {
  /** The owner's context, built once and disposed at close. A failing layer rejects `createOwner`. */
  readonly layer?: Layer.Layer<R>;
  readonly runtime?: never;
}

export interface RuntimeOwnerOptions<R, C> extends OwnerOptions<C> {
  /** A runtime shared by many owners. This owner never disposes it. */
  readonly runtime: Runtime.Runtime<R>;
  readonly layer?: never;
}

export type CreateOwnerOptions<R, C> = LayerOwnerOptions<R, C> | RuntimeOwnerOptions<R, C>;

/** Synchronous on a shared `runtime`; a `layer` has to be built first, so that form resolves once it is. */
export function createOwner<R = never, C = never>(options: RuntimeOwnerOptions<R, C>): Owner<R, C>;
export function createOwner<R = never, C = never>(
  options?: LayerOwnerOptions<R, C>,
): Promise<Owner<R, C>>;
export function createOwner<R, C>(
  options: CreateOwnerOptions<R, C> = {},
): Owner<R, C> | Promise<Owner<R, C>> {
  if (options.runtime) return new RuntimeOwner(options.runtime, undefined, options);
  return ownLayer(options.layer ?? (Layer.empty as Layer.Layer<R>), options);
}

async function ownLayer<R, C>(
  layer: Layer.Layer<R>,
  options: LayerOwnerOptions<R, C>,
): Promise<Owner<R, C>> {
  const managed = ManagedRuntime.make(layer);
  try {
    return new RuntimeOwner(await managed.runtime(), managed, options);
  } catch (error) {
    await managed.dispose();
    throw error;
  }
}

/** Uninterruptible because a release registered by a fiber interrupted mid-acquire carries that interruption into the closing fiber (Effect 3.22) and is otherwise skipped. */
const DEFAULT_GRACE_PERIOD_MS = 5_000;

const closeScope = (scope: Scope.CloseableScope) =>
  Effect.uninterruptible(Scope.close(scope, Exit.void));

const exitOf = <A, E>(fiber: Fiber.RuntimeFiber<A, E>) =>
  new Promise<Exit.Exit<A, E>>((resolve) => fiber.addObserver(resolve));

class RuntimeOwner<R, C> implements Owner<R, C> {
  state: Owner["state"] = "open";
  private readonly runtime: Runtime.Runtime<R>;
  private readonly inFlight = new InFlight();
  private readonly scope: Scope.CloseableScope;
  private readonly fibers: FiberSet.FiberSet;
  private readonly closing = new AbortController();
  private markClosed = () => {};
  private readonly closed = new Promise<void>((resolve) => (this.markClosed = resolve));
  private readonly onFailure: ((failure: OwnerFailure) => void) | undefined;
  private readonly gracePeriodMs: number;
  private readonly carry: Carry<C> | undefined;
  private readonly cursorHost: CursorHost<R>;
  private releasesStarted = false;

  constructor(
    runtime: Runtime.Runtime<R>,
    private readonly managed: ManagedRuntime.ManagedRuntime<R, never> | undefined,
    options: CreateOwnerOptions<R, C>,
  ) {
    this.runtime = Runtime.setFiberRef(runtime, CurrentInFlight, this.inFlight);
    this.onFailure = options.onFailure;
    this.gracePeriodMs = options.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
    this.carry = options.carry;
    const runSync = Runtime.runSync(this.runtime);
    this.scope = runSync(Scope.make());
    this.fibers = runSync(Scope.extend(FiberSet.make(), this.scope));
    this.cursorHost = {
      scope: this.scope,
      closing: this.closing.signal,
      exit: (effect, signal) => this.exit(effect, signal),
      release: (scope) => (this.state === "open" ? this.closeReporting(scope) : Promise.resolve()),
    };
  }

  async run<A, E>(effect: Effect.Effect<A, E, R>, options?: RunOptions<C>): Promise<A> {
    const { exit, interruption } = await this.exit(this.within(effect, options), options?.signal);
    return settle(exit, interruption);
  }

  async runResult<A, E>(
    effect: Effect.Effect<A, E, R>,
    options?: RunOptions<C>,
  ): Promise<Result<A, E>> {
    const { exit, interruption } = await this.exit(this.within(effect, options), options?.signal);
    return toResult(exit, interruption);
  }

  fork<A, E>(effect: Effect.Effect<A, E, R>, options?: DetachOptions<C>): Forked<A, E> {
    this.assertOpen();
    const fiber = this.start(this.within(effect, options));
    let aborted: Aborted | undefined;
    fiber.addObserver((exit) => {
      if (Exit.isFailure(exit) && !Cause.isInterruptedOnly(exit.cause)) {
        this.report({ kind: "fork", cause: exit.cause, label: options?.label });
      }
    });
    const done = exitOf(fiber).then((exit) =>
      toResult(exit, aborted ?? this.interruptionByClose()),
    );
    return {
      interrupt: async () => {
        aborted ??= new Aborted(undefined);
        fiber.unsafeInterruptAsFork(FiberId.none);
        await done;
      },
      whenDone: () => done,
    };
  }

  acquire<A, E>(effect: Effect.Effect<A, E, R | Scope.Scope>): Promise<A> {
    return this.run(Scope.extend(effect, this.scope));
  }

  defer(release: () => void | Promise<void>): void {
    if (this.releasesStarted) {
      void this.release(release);
      return;
    }
    Runtime.runSync(this.runtime)(
      Scope.addFinalizer(
        this.scope,
        Effect.promise(() => this.release(release)),
      ),
    );
  }

  iterate<A, E>(stream: Stream.Stream<A, E, R>, options?: ForkOptions<C>): AsyncIterable<A> {
    return iterableOf(() => this.cursor(stream, options));
  }

  readable<A, E>(stream: Stream.Stream<A, E, R>, options?: ForkOptions<C>): ReadableStream<A> {
    return readableOf(this.cursor(stream, options), this.closing.signal);
  }

  close(): Promise<void> {
    if (this.state !== "open") return Promise.resolve();
    this.state = "closing";
    this.closing.abort(new OwnerClosed());
    void this.shutdown();
    return this.whenClosed();
  }

  whenClosed(): Promise<void> {
    return this.closed;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  private async shutdown(): Promise<void> {
    await Runtime.runPromise(this.runtime)(Fiber.interruptAll(Array.from(this.fibers)));
    const unsettled = await this.inFlight.settled(this.gracePeriodMs);
    if (unsettled > 0) this.report({ kind: "unsettled", callbacks: unsettled });
    this.releasesStarted = true;
    await this.closeReporting(this.scope);
    await this.managed
      ?.dispose()
      .catch((cause: unknown) => this.report({ kind: "release", cause }));
    this.state = "closed";
    this.markClosed();
  }

  private cursor<A, E>(stream: Stream.Stream<A, E, R>, options: ForkOptions<C> | undefined) {
    return new StreamCursor(this.cursorHost, stream, (pull) => this.within(pull, options));
  }

  private start<A, E>(effect: Effect.Effect<A, E, R>): Fiber.RuntimeFiber<A, E> {
    const fiber = Runtime.runFork(this.runtime)(effect, { immediate: false });
    FiberSet.unsafeAdd(this.fibers, fiber);
    return fiber;
  }

  private async closeReporting(scope: Scope.CloseableScope): Promise<void> {
    const exit = await Runtime.runPromiseExit(this.runtime)(closeScope(scope));
    if (Exit.isSuccess(exit)) return;
    for (const cause of [...Cause.failures(exit.cause), ...Cause.defects(exit.cause)]) {
      this.report({ kind: "release", cause });
    }
  }

  private within<A, E>(effect: Effect.Effect<A, E, R>, options: ForkOptions<C> | undefined) {
    return this.carry && options && "context" in options
      ? this.carry.within(options.context as C, effect)
      : effect;
  }

  private async exit<A, E>(
    effect: Effect.Effect<A, E, R>,
    signal: AbortSignal | undefined,
  ): Promise<{ exit: Exit.Exit<A, E>; interruption: OwnerClosed | Aborted | undefined }> {
    this.assertOpen();
    if (signal?.aborted) {
      return {
        exit: Exit.interrupt(FiberId.none),
        interruption: new Aborted(signal.reason),
      };
    }
    const fiber = this.start(effect);
    let aborted: Aborted | undefined;
    const onAbort = () => {
      aborted = new Aborted(signal?.reason);
      fiber.unsafeInterruptAsFork(FiberId.none);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const exit = await exitOf(fiber);
    signal?.removeEventListener("abort", onAbort);
    return {
      exit,
      interruption: aborted ?? this.interruptionByClose(),
    };
  }

  private interruptionByClose(): OwnerClosed | undefined {
    return this.state === "open" ? undefined : new OwnerClosed();
  }

  private async release(release: () => void | Promise<void>): Promise<void> {
    try {
      await release();
    } catch (cause) {
      if (!(cause instanceof OwnerClosed)) this.report({ kind: "release", cause });
    }
  }

  private report(failure: OwnerFailure): void {
    try {
      if (this.onFailure) return this.onFailure(failure);
    } catch (hookFailure) {
      this.log("onFailure threw", hookFailure);
    }
    this.log(`Owner ${failure.kind} failure`, "cause" in failure ? failure.cause : failure);
  }

  private log(message: string, cause: unknown): void {
    Runtime.runSync(this.runtime)(Effect.logError(message, cause));
  }

  private assertOpen(): void {
    if (this.state !== "open") throw new OwnerClosed();
  }
}
