import { Effect } from "effect";
import type { Carry } from "./carry.js";

/** JavaScript → Effect. Interrupting the effect aborts `signal`; a rejection is the typed failure, unwrapped. */
export function fromPromise<A>(fn: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, unknown>;
/** Same, handing the callback the fiber's context so it can pass it back in through `run({ context })`. */
export function fromPromise<A, C>(
  fn: (signal: AbortSignal, context: C) => Promise<A>,
  carry: Carry<C>,
): Effect.Effect<A, unknown>;
export function fromPromise<A, C>(
  fn: (signal: AbortSignal, context?: C) => Promise<A>,
  carry?: Carry<C>,
): Effect.Effect<A, unknown> {
  const crossing = (context?: C) =>
    Effect.tryPromise({
      try: (signal) => fn(signal, context),
      catch: (error) => error,
    });
  return carry ? Effect.flatMap(carry.read, crossing) : crossing();
}
