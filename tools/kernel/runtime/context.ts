import { AsyncLocalStorage } from "node:async_hooks";
import type { Outcome } from "./outcome.ts";
import type { Owner } from "./owner.ts";

export interface OpRef {
  readonly id: string;
  readonly name: string;
  readonly parentId?: string;
}

export interface ExecutionRef {
  readonly id: string;
  readonly sessionId: string;
  readonly tick: number;
}

export interface SessionRef {
  readonly id: string;
}

export interface JournalRecord {
  readonly seq: number;
  readonly op: OpRef;
  readonly digest: string;
  readonly startedAt: number;
  readonly executionId?: string;
}

/** Append-only operation records: the audit, not the checkpoint. */
export interface Journal {
  start(op: OpRef, digest: string, executionId?: string): JournalRecord;
  end(record: JournalRecord, outcome: Outcome<unknown>): void;
}

export interface Bus {
  publish(topic: string, payload: unknown): void;
}

export type LogLevel = "debug" | "info" | "notice" | "warning" | "error";
export type Log = (level: LogLevel, message: string, data?: Record<string, unknown>) => void;

export interface Tracer {
  span<T>(name: string, fn: () => T): T;
}

export interface Metrics {
  histogram(name: string, value: number, attributes?: Record<string, string>): void;
}

export interface Context {
  readonly owner: Owner;
  readonly signal: AbortSignal;
  /** Absent only on a root context, before any operation has been invoked. */
  readonly op?: OpRef;
  readonly execution?: ExecutionRef;
  readonly session?: SessionRef;
  readonly principal?: string;
  readonly actor?: string;
  readonly journal: Journal;
  readonly bus: Bus;
  readonly log: Log;
  readonly trace: Tracer;
  readonly metrics: Metrics;
  readonly [slot: symbol]: unknown;
}

const current = new AsyncLocalStorage<Context>();

export const Context = {
  /** For auto-parenting only; handlers receive `ctx` explicitly. */
  current: (): Context | undefined => current.getStore(),
  run: <T>(ctx: Context, fn: () => Promise<T>): Promise<T> => current.run(ctx, fn),
  root: (fields: Omit<Context, "signal" | "op">): Context =>
    Object.freeze({ ...fields, signal: fields.owner.signal }),
  /** A new frozen record; `signal` follows `owner` unless the patch sets it. */
  child: (parent: Context, patch: Partial<Context>): Context =>
    Object.freeze({
      ...parent,
      ...(patch.owner ? { signal: patch.owner.signal } : {}),
      ...patch,
    }),
};
