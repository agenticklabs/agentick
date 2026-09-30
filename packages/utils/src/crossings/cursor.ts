import { Cause, type Chunk, Effect, ExecutionStrategy, Exit, Option, Scope, Stream } from "effect";
import { asError } from "./outcome.js";

const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined };

export interface CursorHost<R> {
  readonly scope: Scope.Scope;
  isOpen(): boolean;
  /** Runs `effect` as an owned fiber; rejects when the owner is no longer open. */
  exit<A, E>(effect: Effect.Effect<A, E, R>, signal: AbortSignal): Promise<Exit.Exit<A, E>>;
  /** Closes a child of the owner's scope, or waits for the owner's close, which closes it. */
  release(scope: Scope.CloseableScope): Promise<void>;
}

export interface Cursor<A> {
  next(): Promise<IteratorResult<A, undefined>>;
  end(): Promise<void>;
}

/** A pull-per-`next()` reader over a stream: no fiber runs between pulls, and the stream's resources live in a child of the owner's scope. */
export class StreamCursor<A, E, R> implements Cursor<A> {
  private readonly buffer: A[] = [];
  private readonly ending = new AbortController();
  private scope: Scope.CloseableScope | undefined;
  private pull: Effect.Effect<Chunk.Chunk<A>, Option.Option<E>, R> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly host: CursorHost<R>,
    private readonly stream: Stream.Stream<A, E, R>,
  ) {}

  next(): Promise<IteratorResult<A, undefined>> {
    const step = this.queue.then(() => this.step());
    this.queue = step.catch(() => {});
    return step;
  }

  async end(): Promise<void> {
    this.ending.abort();
    await this.queue;
    await this.releaseScope();
  }

  private async step(): Promise<IteratorResult<A, undefined>> {
    if (this.ending.signal.aborted || !this.host.isOpen()) return this.finish();
    if (this.buffer.length > 0) return { done: false, value: this.buffer.shift() as A };
    const exit = await this.host.exit(this.pullOnce(), this.ending.signal).catch(() => undefined);
    if (exit !== undefined && Exit.isSuccess(exit)) {
      this.buffer.push(...exit.value);
      return this.step();
    }
    await this.finish();
    if (exit === undefined || Exit.isInterrupted(exit)) return DONE;
    const failure = Cause.failureOption(exit.cause);
    if (Option.isNone(failure)) throw asError(Cause.squash(exit.cause));
    if (Option.isNone(failure.value)) return DONE;
    throw failure.value.value;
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

  private async finish(): Promise<IteratorReturnResult<undefined>> {
    this.ending.abort();
    this.buffer.length = 0;
    await this.releaseScope();
    return DONE;
  }

  private async releaseScope(): Promise<void> {
    if (this.scope) await this.host.release(this.scope);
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

export function readableOf<A>(cursor: Cursor<A>): ReadableStream<A> {
  return new ReadableStream<A>(
    {
      async pull(controller) {
        const result = await cursor.next();
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      },
      cancel: () => cursor.end(),
    },
    { highWaterMark: 0 },
  );
}
