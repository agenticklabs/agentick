import { createHash, randomUUID } from "node:crypto";
import { Context, type OpRef } from "./context.ts";
import type { Operation } from "./operation.ts";
import { failed, interrupted, succeeded, Vetoed, type Verdict } from "./outcome.ts";
import { OutputInvalid, validate } from "./schema.ts";

export type Middleware<I, O> = (
  input: I,
  ctx: Context,
  next: (input: I) => Promise<O>,
) => Promise<O>;

export type Guard<I> = (input: I, ctx: Context) => Verdict | Promise<Verdict>;

export type Handler<I, O> = (input: I, ctx: Context) => Promise<O>;

export interface Procedure<I, O> {
  (input: I, parent: Context): Promise<O>;
  readonly op: Operation<I, O>;
  /** A new procedure with `mw` innermost; this one is unchanged. */
  use(mw: Middleware<I, O>): Procedure<I, O>;
}

export function procedure<I, O>(
  op: Operation<I, O>,
  handler: Handler<I, O>,
  chain: readonly Middleware<I, O>[] = [],
): Procedure<I, O> {
  const call = async (input: I, parent: Context): Promise<O> => {
    const ref = childOp(op.name, parent.op);
    const ctx = Context.child(parent, { op: ref });
    const record = ctx.journal.start(ref, digest(input), parent.execution?.id);
    try {
      const valid = await validate(op.input, input);
      const raw = await Context.run(ctx, () =>
        ctx.owner.run(() => runChain(chain, valid, ctx, (i) => handler(i, ctx))),
      );
      const value = await validate(op.output, raw, OutputInvalid);
      ctx.journal.end(record, succeeded(value));
      return value;
    } catch (cause) {
      ctx.journal.end(record, ctx.signal.aborted ? interrupted(ctx.signal.reason) : failed(cause));
      throw cause;
    }
  };
  return Object.freeze(
    Object.assign(call, {
      op,
      use: (mw: Middleware<I, O>) => procedure(op, handler, [...chain, mw]),
    }),
  );
}

export const asMiddleware =
  <I, O>(guard: Guard<I>): Middleware<I, O> =>
  async (input, ctx, next) => {
    const verdict = await guard(input, ctx);
    if (verdict.kind === "veto") throw new Vetoed(verdict.reason, verdict.code);
    return next(input);
  };

export function runChain<I, O>(
  chain: readonly Middleware<I, O>[],
  input: I,
  ctx: Context,
  terminal: (input: I) => Promise<O>,
): Promise<O> {
  const at =
    (index: number) =>
    (next: I): Promise<O> => {
      const mw = chain[index];
      return mw ? mw(next, ctx, at(index + 1)) : terminal(next);
    };
  return at(0)(input);
}

function childOp(name: string, parent: OpRef | undefined): OpRef {
  const id = randomUUID();
  return parent ? { id, name, parentId: parent.id } : { id, name };
}

function digest(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
  return createHash("sha256")
    .update(canonical ?? "undefined")
    .digest("hex");
}
