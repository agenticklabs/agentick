import type { EventDefs, Proposal } from "./events.js";
import type { Fold } from "./fold.js";

/** A decision not to record anything: a value, never a throw, and never history. */
export interface Refusal {
  readonly kind: "refused";
  readonly reason: string;
  readonly detail?: unknown;
}

export const refuse = (reason: string, detail?: unknown): Refusal =>
  detail === undefined ? { kind: "refused", reason } : { kind: "refused", reason, detail };

export const isRefusal = (value: unknown): value is Refusal =>
  typeof value === "object" && value !== null && (value as Refusal).kind === "refused";

/**
 * `(state, command) → proposals | refusal`, pure and synchronous. A proposal is an event
 * literal, `{ type: "paid", data }`, checked against the stream type; the type's constructors
 * build the same thing outside a declaration. An empty array records nothing.
 */
export type Handler<S, D extends EventDefs, C> = (
  state: S,
  command: C,
) => readonly Proposal<D>[] | Refusal;

// oxlint-disable-next-line typescript/no-explicit-any
export type Handlers<S, D extends EventDefs> = Record<string, Handler<S, D, any>>;

export type CommandOf<H, K extends keyof H> =
  H[K] extends Handler<infer _S, infer _D, infer C> ? C : never;

export interface Decider<S, D extends EventDefs, H extends Handlers<S, D>> {
  readonly fold: Fold<S, D>;
  readonly handlers: H;
}

export function decider<S, D extends EventDefs, const H extends Handlers<S, D>>(
  fold: Fold<S, D>,
  handlers: H,
): Decider<S, D, H> {
  return Object.freeze({ fold, handlers });
}
