import type { HandlerVerdict } from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";
import { AgentickError, registerAgentickError } from "./errors.ts";

export type Outcome<A, E = unknown> =
  | { readonly kind: "succeeded"; readonly value: A }
  | { readonly kind: "failed"; readonly error: E }
  | { readonly kind: "interrupted"; readonly reason: unknown };

export const succeeded = <A>(value: A): Outcome<A, never> => ({ kind: "succeeded", value });
export const failed = <E>(error: E): Outcome<never, E> => ({ kind: "failed", error });
export const interrupted = (reason: unknown): Outcome<never, never> => ({
  kind: "interrupted",
  reason,
});

type Of<K extends Outcome<unknown>["kind"], A, E> = Extract<Outcome<A, E>, { kind: K }>;
export const isSucceeded = <A, E>(o: Outcome<A, E>): o is Of<"succeeded", A, E> =>
  o.kind === "succeeded";
export const isFailed = <A, E>(o: Outcome<A, E>): o is Of<"failed", A, E> => o.kind === "failed";
export const isInterrupted = <A, E>(o: Outcome<A, E>): o is Of<"interrupted", A, E> =>
  o.kind === "interrupted";

/** A guard admits or refuses; it never defers or replaces. */
export type Verdict = Extract<HandlerVerdict, { readonly kind: "proceed" | "veto" }>;

export const proceed: Verdict = Object.freeze({ kind: "proceed" });

export const veto = (reason?: string, code?: string): Verdict =>
  Object.freeze({
    kind: "veto",
    ...omitUndefined({ reason, code }),
  });

export class Vetoed extends AgentickError {
  readonly _tag = "Vetoed" as const;
  readonly reason?: string;
  /** The verdict's code; `code` on the base is the JSON-RPC number. */
  readonly vetoCode?: string;
  constructor(
    args: { readonly reason?: string | undefined; readonly vetoCode?: string | undefined } = {},
  ) {
    super(args.reason ?? "vetoed");
    if (args.reason !== undefined) this.reason = args.reason;
    if (args.vetoCode !== undefined) this.vetoCode = args.vetoCode;
  }
}
registerAgentickError("Vetoed", Vetoed);
