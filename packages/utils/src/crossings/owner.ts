import {
  Cause,
  Effect,
  Exit,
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
import { settle, toResult, type Result } from "./outcome.js";

/** `context` is restored in the new fiber through the owner's carry; with no carry (`C = never`) it can't be passed. */
export interface ForkOptions<C = never> {
  readonly context?: C;
}

export interface RunOptions<C = never> extends ForkOptions<C> {
  readonly signal?: AbortSignal;
}

export interface Owner<R = never, C = never> {
  /** Effect → Promise on this owner's runtime. Aborting `signal` interrupts the run. */
  run<A, E>(effect: Effect.Effect<A, E, R>, options?: RunOptions<C>): Promise<A>;
  /** `run` with the outcome as a value, so typed failures stay typed. */
  runResult<A, E>(effect: Effect.Effect<A, E, R>, options?: RunOptions<C>): Promise<Result<A, E>>;
  /** Background work held by this owner. Throws `OwnerClosed` after close. A failure is reported to `onFailure`. */
  fork<A, E>(effect: Effect.Effect<A, E, R>, options?: ForkOptions<C>): void;
  /** Acquire a resource into this owner: released when the owner closes, in reverse order. */
  acquire<A, E>(effect: Effect.Effect<A, E, R | Scope.Scope>): Promise<A>;
  /** Register a release to run on close. Runs immediately if already closed. */
  defer(release: () => void | Promise<void>): void;
  /** Stream → AsyncIterable. `break` / `return()` interrupts upstream. Ends when the owner closes. */
  iterate<A, E>(stream: Stream.Stream<A, E, R>): AsyncIterable<A>;
  /** Stream → ReadableStream. `cancel()` interrupts upstream; pulls only on demand. Ends when the owner closes. */
  readable<A, E>(stream: Stream.Stream<A, E, R>): ReadableStream<A>;
  /** Interrupt owned work, end iterators and streams, run releases in reverse, dispose the runtime. Once. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  readonly state: "open" | "closing" | "closed";
}

export interface CreateOwnerOptions<R, C> {
  /** The owner's context, built once. A failing layer rejects `createOwner`. */
  readonly layer?: Layer.Layer<R>;
  /** Forked failures and failed releases. Without it they go to the runtime's logger at error level. */
  readonly onFailure?: (failure: OwnerFailure) => void;
  readonly carry?: Carry<C>;
}

export async function createOwner<R = never, C = never>(
  options: CreateOwnerOptions<R, C> = {},
): Promise<Owner<R, C>> {
  const managed = ManagedRuntime.make(options.layer ?? (Layer.empty as Layer.Layer<R>));
  try {
    return new RuntimeOwner(managed, await managed.runtime(), options.onFailure, options.carry);
  } catch (error) {
    await managed.dispose();
    throw error;
  }
}

/** Uninterruptible because a release registered by a fiber interrupted mid-acquire carries that interruption into the closing fiber (Effect 3.22) and is otherwise skipped. */
const closeScope = (scope: Scope.CloseableScope) =>
  Effect.uninterruptible(Scope.close(scope, Exit.void));

class RuntimeOwner<R, C> implements Owner<R, C> {
  state: Owner["state"] = "open";
  private readonly scope = Effect.runSync(Scope.make());
  private readonly fibers = Effect.runSync(Scope.extend(FiberSet.make(), this.scope));
  private releasesStarted = false;
  private closing: Promise<void> | undefined;

  constructor(
    private readonly managed: ManagedRuntime.ManagedRuntime<R, never>,
    private readonly runtime: Runtime.Runtime<R>,
    private readonly onFailure: ((failure: OwnerFailure) => void) | undefined,
    private readonly carry: Carry<C> | undefined,
  ) {}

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

  fork<A, E>(effect: Effect.Effect<A, E, R>, options?: ForkOptions<C>): void {
    this.assertOpen();
    const reported = this.within(effect, options).pipe(
      Effect.catchAllCause((cause) =>
        Cause.isInterruptedOnly(cause)
          ? Effect.void
          : Effect.sync(() => this.report({ kind: "fork", cause })),
      ),
    );
    Runtime.runSync(this.runtime)(FiberSet.run(this.fibers, reported));
  }

  acquire<A, E>(effect: Effect.Effect<A, E, R | Scope.Scope>): Promise<A> {
    return this.run(Scope.extend(effect, this.scope));
  }

  defer(release: () => void | Promise<void>): void {
    if (this.releasesStarted) {
      void this.release(release);
      return;
    }
    Effect.runSync(
      Scope.addFinalizer(
        this.scope,
        Effect.promise(() => this.release(release)),
      ),
    );
  }

  iterate<A, E>(stream: Stream.Stream<A, E, R>): AsyncIterable<A> {
    return iterableOf(() => new StreamCursor(this.cursorHost, stream));
  }

  readable<A, E>(stream: Stream.Stream<A, E, R>): ReadableStream<A> {
    return readableOf(new StreamCursor(this.cursorHost, stream));
  }

  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  private async shutdown(): Promise<void> {
    this.state = "closing";
    await Effect.runPromise(FiberSet.clear(this.fibers));
    this.releasesStarted = true;
    await this.closeReporting(this.scope);
    await this.managed.dispose();
    this.state = "closed";
  }

  private readonly cursorHost: CursorHost<R> = {
    scope: this.scope,
    isOpen: () => this.state === "open",
    exit: async (effect, signal) => (await this.exit(effect, signal)).exit,
    release: (scope) => (this.state === "open" ? this.closeReporting(scope) : this.close()),
  };

  private async closeReporting(scope: Scope.CloseableScope): Promise<void> {
    const exit = await Effect.runPromiseExit(closeScope(scope));
    if (Exit.isFailure(exit)) {
      for (const cause of Cause.defects(exit.cause)) this.report({ kind: "release", cause });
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
    const fiber = Runtime.runSync(this.runtime)(FiberSet.run(this.fibers, effect));
    let aborted: Aborted | undefined;
    const onAbort = () => {
      aborted = new Aborted(signal?.reason);
      fiber.unsafeInterruptAsFork(FiberId.none);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const exit = await new Promise<Exit.Exit<A, E>>((resolve) => fiber.addObserver(resolve));
    signal?.removeEventListener("abort", onAbort);
    return {
      exit,
      interruption: aborted ?? (this.state === "open" ? undefined : new OwnerClosed()),
    };
  }

  private async release(release: () => void | Promise<void>): Promise<void> {
    try {
      await release();
    } catch (cause) {
      this.report({ kind: "release", cause });
    }
  }

  private report(failure: OwnerFailure): void {
    try {
      if (this.onFailure) return this.onFailure(failure);
    } catch (hookFailure) {
      this.log("onFailure threw", hookFailure);
    }
    this.log(`Owner ${failure.kind} failure`, failure.cause);
  }

  private log(message: string, cause: unknown): void {
    Runtime.runSync(this.runtime)(Effect.logError(message, cause));
  }

  private assertOpen(): void {
    if (this.state !== "open") throw new OwnerClosed();
  }
}
