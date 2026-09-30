import type { Effect } from "effect";

/** How a context value `C` crosses: read from the current fiber, restored around an effect. The kit never inspects `C`. */
export interface Carry<C> {
  readonly read: Effect.Effect<C>;
  readonly within: <A, E, R>(context: C, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}
