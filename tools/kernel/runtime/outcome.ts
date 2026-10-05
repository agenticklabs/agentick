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

export type Verdict =
  | { readonly kind: "proceed" }
  | { readonly kind: "veto"; readonly reason?: string; readonly code?: string };

export const proceed: Verdict = Object.freeze({ kind: "proceed" });

export const veto = (reason?: string, code?: string): Verdict =>
  Object.freeze({
    kind: "veto",
    ...(reason === undefined ? {} : { reason }),
    ...(code === undefined ? {} : { code }),
  });

export class Vetoed extends Error {
  override readonly name = "Vetoed";
  readonly code: string | undefined;
  constructor(reason?: string, code?: string) {
    super(reason ?? "vetoed");
    this.code = code;
  }
}
