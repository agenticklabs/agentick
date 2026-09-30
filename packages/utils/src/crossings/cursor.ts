import { Cause, Chunk, Effect, ExecutionStrategy, Exit, Option, Scope, Stream } from "effect";
import { type Aborted, OwnerClosed } from "./errors.js";
import { asError } from "./outcome.js";

const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined };

export interface CursorHost<R> {
  readonly scope: Scope.Scope;
  /** Aborted with `OwnerClosed` the moment the owner starts closing. */
  readonly closing: AbortSignal;
  /** Runs `effect` as an owned fiber, naming who interrupted it; rejects when the owner is no longer open. */
  exit<A, E>(
    effect: Effect.Effect<A, E, R>,
    signal: AbortSignal,
  ): Promise<{ exit: Exit.Exit<A, E>; interruption: OwnerClosed | Aborted | undefined }>;
  /** Closes a child of the owner's scope while the owner is open; once it is closing, its own close does, so this never waits on it. */
  release(scope: Scope.CloseableScope): Promise<void>;
}

export interface Cursor<A> {
  next(): Promise<IteratorResult<A, undefined>>;
  end(): Promise<void>;
}

type Within<R> = <A, E>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/**
 * A pull-per-`next()` reader over a stream: no fiber runs between pulls, and the stream's resources live in a child of the owner's scope.
 * It ends `done` when the stream ends or the consumer ends it, and throws `OwnerClosed` once when the owner closes under it.
 */
export class StreamCursor<A, E, R> implements Cursor<A> {
  private chunk: ReadonlyArray<A> = [];
  private index = 0;
  private finished = false;
  private released: Promise<void> | undefined;
  private readonly ending = new AbortController();
  private scope: Scope.CloseableScope | undefined;
  private pull: Effect.Effect<Chunk.Chunk<A>, Option.Option<E>, R> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly host: CursorHost<R>,
    private readonly stream: Stream.Stream<A, E, R>,
    private readonly within: Within<R>,
  ) {}

  next(): Promise<IteratorResult<A, undefined>> {
    const step = this.queue.then(() => this.step());
    this.queue = step.catch(() => {});
    return step;
  }

  async end(): Promise<void> {
    this.ending.abort();
    await this.queue;
    await this.finish();
  }

  private async step(): Promise<IteratorResult<A, undefined>> {
    if (this.finished || this.ending.signal.aborted) return this.finish();
    if (this.host.closing.aborted) return this.fail(new OwnerClosed());
    if (this.index < this.chunk.length)
      return { done: false, value: this.chunk[this.index++] as A };
    const { exit, interruption } = await this.host.exit(
      this.within(this.pullOnce()),
      this.ending.signal,
    );
    if (Exit.isSuccess(exit)) {
      this.chunk = Chunk.toReadonlyArray(exit.value);
      this.index = 0;
      return this.step();
    }
    const failure = Cause.failureOption(exit.cause);
    if (Option.isSome(failure)) {
      return Option.isNone(failure.value) ? this.finish() : this.fail(failure.value.value);
    }
    if (interruption === undefined || !Cause.isInterruptedOnly(exit.cause)) {
      return this.fail(asError(Cause.squash(exit.cause)));
    }
    return interruption instanceof OwnerClosed ? this.fail(interruption) : this.finish();
  }

  private pullOnce(): Effect.Effect<Chunk.Chunk<A>, Option.Option<E>, R> {
    if (this.pull) return this.pull;
    return Effect.gen(this, function* () {
      const scope = yield* Scope.fork(this.host.scope, ExecutionStrategy.sequential);
      this.scope = scope;
      this.pull = yield* Scope.extend(Stream.toPull(this.stream), scope);
      return yield* this.pull;
    });
  }

  private async fail(error: unknown): Promise<never> {
    await this.finish();
    throw error;
  }

  private async finish(): Promise<IteratorReturnResult<undefined>> {
    this.finished = true;
    this.chunk = [];
    this.released ??= this.scope ? this.host.release(this.scope) : Promise.resolve();
    await this.released;
    return DONE;
  }
}

export function iterableOf<A>(open: () => Cursor<A>): AsyncIterable<A> {
  return {
    [Symbol.asyncIterator]() {
      const cursor = open();
      return {
        next: () => cursor.next(),
        return: async () => {
          await cursor.end();
          return DONE;
        },
      };
    },
  };
}

/** The owner's close errors the stream at once, so a pending read rejects `OwnerClosed` before any release can cancel it. */
export function readableOf<A>(cursor: Cursor<A>, closing: AbortSignal): ReadableStream<A> {
  let unlisten = () => {};
  return new ReadableStream<A>(
    {
      start(controller) {
        const onClosing = () => controller.error(closing.reason);
        closing.addEventListener("abort", onClosing, { once: true });
        unlisten = () => closing.removeEventListener("abort", onClosing);
      },
      async pull(controller) {
        const result = await cursor.next().catch((error: unknown) => {
          unlisten();
          throw error;
        });
        if (!result.done) return controller.enqueue(result.value);
        unlisten();
        controller.close();
      },
      cancel: () => {
        unlisten();
        return cursor.end();
      },
    },
    { highWaterMark: 0 },
  );
}
