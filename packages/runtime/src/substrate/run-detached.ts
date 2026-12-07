/**
 * `runDetached` — run an Effect whose failure is diagnostics, never a
 * process signal.
 *
 * The contract every fire-and-forget site needs and each had hand-rolled
 * (or forgotten): a floating `Effect.runPromise(...)` whose rejection
 * nobody observes is an unhandled rejection, and Node's default for those
 * is process death — one harness's hiccup projected onto the whole
 * server. This is the ONE place a detached effect is allowed to
 * run; `scripts/detached-effect-gate.mjs` holds the line.
 *
 * Loud by default: a sink that swallowed would reintroduce the silent
 * half of the same bug. Harnesses bind their own log facet via
 * `BaseHarness.runDetached`.
 */

import { Effect } from "effect";
import { OwnerClosed } from "@agentick/utils/crossings";

export function defaultDetachedSink(error: unknown): void {
  console.error("[agentick] detached work failed:", error);
}

export function runDetached<A, E>(
  effect: Effect.Effect<A, E, never>,
  onError: (error: unknown) => void = defaultDetachedSink,
): void {
  Effect.runPromise(effect).then(undefined, onError);
}

/**
 * {@link runDetached} for work that is already a promise: a command on a
 * harness, a release. `OwnerClosed` is dropped — the harness the work was
 * for has closed, and closed is where the work was headed.
 */
export function detach(
  work: PromiseLike<unknown> | void,
  onError: (error: unknown) => void = defaultDetachedSink,
): void {
  Promise.resolve(work).then(undefined, (error: unknown) => {
    if (!(error instanceof OwnerClosed)) onError(error);
  });
}
