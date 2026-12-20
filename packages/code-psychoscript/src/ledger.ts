/**
 * What the engine keeps about a run, in the run itself.
 *
 * psychoscript saves `run.metadata` with a suspended state and hands it back on resume, so it is
 * where the run's own facts live: the budgets it started under, the output bytes it has kept,
 * and the durable calls still waiting. A resumed run reads them back from the state rather than
 * from the context it resumed into.
 */

import type { Json } from "psychoscript";
import type { CodeBudgets, CodePendingCall } from "@agentick/code";

export type Ledger = {
  readonly budgets: { readonly timeMs: number | null; readonly outputBytes: number | null };
  readonly spent: number;
  /** Durable calls started and not yet answered, by key, in the order they started. */
  readonly pending: { readonly [key: string]: { readonly binding: string; readonly data: Json } };
};

export function freshLedger(budgets: CodeBudgets): Ledger {
  return {
    budgets: { timeMs: budgets.timeMs ?? null, outputBytes: budgets.outputBytes ?? null },
    spent: 0,
    pending: {},
  };
}

/** @throws {TypeError} metadata this engine did not write. */
export function readLedger(metadata: Json): Ledger {
  if (!isLedger(metadata)) throw new TypeError("psychoscript: the run's metadata is not a ledger");
  return metadata;
}

export function waitingOn(ledger: Ledger): readonly CodePendingCall[] {
  return Object.entries(ledger.pending).map(([key, call]) => ({
    binding: call.binding,
    key,
    data: call.data,
  }));
}

export function withPending(ledger: Ledger, key: string, binding: string, data: Json): Ledger {
  return { ...ledger, pending: { ...ledger.pending, [key]: { binding, data } } };
}

export function withoutPending(ledger: Ledger, key: string): Ledger {
  const { [key]: _answered, ...pending } = ledger.pending;
  return { ...ledger, pending };
}

export function isJson(value: unknown): value is Json {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  if (typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) && Object.values(value).every(isJson)
  );
}

function isLedger(value: Json): value is Ledger {
  if (!isObject(value) || typeof value.spent !== "number") return false;
  const { budgets, pending } = value;
  if (!isObject(budgets) || !isLimit(budgets.timeMs) || !isLimit(budgets.outputBytes)) return false;
  return (
    isObject(pending) &&
    Object.values(pending).every(
      (call) => isObject(call) && typeof call.binding === "string" && "data" in call,
    )
  );
}

function isObject(value: Json | undefined): value is { readonly [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLimit(value: Json | undefined): value is number | null {
  return value === null || typeof value === "number";
}
