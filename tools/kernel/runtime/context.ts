import type { EventScope, Observability, Ops, RuntimeContext } from "@agentick/spec";
import { AsyncLocalStorage } from "node:async_hooks";
import type { BusNode } from "../substrate/bus.ts";
import type { Journal } from "../substrate/journal.ts";
import type { Owner } from "./owner.ts";
import { runInline } from "./procedure.ts";

export interface OpRef {
  readonly id: string;
  readonly name: string;
  readonly parentId?: string;
}

/** Fields a module adds to every context: `declare module "…/context.ts" { interface ContextExtensions {…} }`. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ContextExtensions {}

export interface Context
  extends
    EventScope,
    Pick<RuntimeContext, "requestId" | "traceparent" | "traceLink" | "user">,
    Observability,
    Pick<Ops, "run">,
    ContextExtensions {
  /** The scope this context was derived for: `host`, `host/session:s1`, … */
  readonly address: string;
  readonly owner: Owner;
  readonly signal: AbortSignal;
  /** Absent only on a root context, before any operation has been invoked. */
  readonly op?: OpRef;
  /** `tickId`'s number, for step ids. */
  readonly tick?: number;
  readonly journal: Journal;
  readonly bus: BusNode;
}

type Fields = Omit<Context, "run">;

const current = new AsyncLocalStorage<Context>();

/** `run` is bound per record so it parents under this record's `op`. */
function seal(fields: Fields): Context {
  const ctx: Context = { ...fields, run: (...args: [never, never]) => runInline(ctx, ...args) };
  return Object.freeze(ctx);
}

export const Context = {
  /** For auto-parenting only; handlers receive `ctx` explicitly. */
  current: (): Context | undefined => current.getStore(),
  run: <T>(ctx: Context, fn: () => Promise<T>): Promise<T> => current.run(ctx, fn),
  root: (fields: Omit<Fields, "signal" | "op">): Context =>
    seal({ ...fields, signal: fields.owner.signal }),
  /** A new frozen record; `signal` follows `owner` unless the patch sets it. */
  derive: (parent: Context, patch: Partial<Fields>): Context =>
    seal({ ...parent, ...(patch.owner ? { signal: patch.owner.signal } : {}), ...patch }),
};
