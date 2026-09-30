import { Cause, Chunk, Exit } from "effect";
import type { Aborted, OwnerClosed } from "./errors.js";

export type Result<A, E> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: E }
  | { readonly ok: false; readonly interrupted: true; readonly reason: OwnerClosed | Aborted }
  | { readonly ok: false; readonly defect: unknown };

/** `interruption` names who interrupted the run; `undefined` means the effect interrupted itself, which is a defect. */
export function toResult<A, E>(
  exit: Exit.Exit<A, E>,
  interruption: OwnerClosed | Aborted | undefined,
): Result<A, E> {
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
  const failure = Chunk.head(Cause.failures(exit.cause));
  if (failure._tag === "Some") return { ok: false, error: failure.value };
  const defect = Chunk.head(Cause.defects(exit.cause));
  if (defect._tag === "Some") return { ok: false, defect: defect.value };
  if (interruption === undefined) return { ok: false, defect: Cause.squash(exit.cause) };
  return { ok: false, interrupted: true, reason: interruption };
}

export function settle<A, E>(
  exit: Exit.Exit<A, E>,
  interruption: OwnerClosed | Aborted | undefined,
): A {
  const result = toResult(exit, interruption);
  if (result.ok) return result.value;
  if ("error" in result) throw attachFullCause(result.error, exit);
  if ("defect" in result) throw asError(result.defect);
  throw result.reason;
}

function attachFullCause<E>(error: E, exit: Exit.Exit<unknown, E>): E {
  if (Exit.isFailure(exit) && Chunk.size(Cause.failures(exit.cause)) > 1 && canCarryCause(error)) {
    Object.defineProperty(error, "cause", {
      value: exit.cause,
      configurable: true,
      writable: true,
    });
  }
  return error;
}

function canCarryCause(error: unknown): error is object {
  return typeof error === "object" && error !== null && !Object.hasOwn(error, "cause");
}

export function asError(defect: unknown): Error {
  return defect instanceof Error
    ? defect
    : new Error("The effect died with a non-Error defect", { cause: defect });
}
