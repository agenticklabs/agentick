import { createHash, randomUUID } from "node:crypto";
import { jsonSchema, type RunOptions } from "@agentick/spec";
import { Context, type OpRef } from "./context.ts";
import { isStreamOutput, operation, type Operation } from "./operation.ts";
import { failed, interrupted, succeeded, Vetoed, type Outcome, type Verdict } from "./outcome.ts";
import type { OwnerClosed } from "./owner.ts";
import { OutputInvalid, validate, type Schema, type SchemaViolation } from "./schema.ts";

/** What any procedure can fail with, whatever its operation declares. */
export type ProcedureErrorChannel = OwnerClosed | Vetoed | SchemaViolation | OutputInvalid;

export type Middleware<I, O> = (
  input: I,
  ctx: Context,
  next: (input: I) => Promise<O>,
) => Promise<O>;

export type Guard<I> = (input: I, ctx: Context) => Verdict | Promise<Verdict>;

export type Handler<I, O> = (input: I, ctx: Context) => Promise<O>;

export type ProcedureOf<Op> =
  Op extends Operation<infer I, infer O, infer E> ? Procedure<I, O, E> : never;

export interface Procedure<I, O, E = never> {
  (input: I, parent: Context): Promise<O>;
  /** The result face: the same call, its failure returned as data instead of thrown. */
  outcome(input: I, parent: Context): Promise<Outcome<O, E | ProcedureErrorChannel>>;
  readonly op: Operation<I, O, E>;
  /** A new procedure with `mw` innermost; this one is unchanged. */
  use(mw: Middleware<I, O>): Procedure<I, O, E>;
}

export function procedure<I, O, E = never>(
  op: Operation<I, O, E>,
  handler: Handler<I, O>,
  chain: readonly Middleware<I, O>[] = [],
): Procedure<I, O, E> {
  const call = async (input: I, parent: Context): Promise<O> => {
    const ref = childOp(op.name, parent.op);
    const ctx = Context.derive(parent, { op: ref });
    const { address, executionId } = ctx;
    const scope = executionId ? { address, executionId } : { address };
    const record = ctx.journal.start(ref, digest(input), scope);
    const end = (outcome: Outcome<unknown>) => ctx.journal.end(record, outcome);
    try {
      const checked = await validate(op.input, input);
      if (checked.kind === "failed") throw checked.error;
      const valid = checked.value;
      const raw = await Context.run(ctx, () =>
        ctx.owner.run(() => runChain(chain, valid, ctx, (i) => handler(i, ctx))),
      );
      if (isStreamOutput(op.output)) {
        return observe(raw as ReadableStream<unknown>, op.output.stream, ctx, end) as O;
      }
      const value = await validOutput(op.output, raw);
      end(succeeded(value));
      return value;
    } catch (cause) {
      end(settledBy(ctx, cause));
      throw cause;
    }
  };
  const outcome = (input: I, parent: Context) =>
    call(input, parent).then(succeeded, (cause: unknown) =>
      settledBy(parent, cause as E | ProcedureErrorChannel),
    );
  return Object.freeze(
    Object.assign(call, {
      op,
      outcome,
      use: (mw: Middleware<I, O>) => procedure(op, handler, [...chain, mw]),
    }),
  );
}

const settledBy = <E>(ctx: Context, cause: E): Outcome<never, E> =>
  ctx.signal.aborted ? interrupted(ctx.signal.reason) : failed(cause);

/**
 * The returned stream is the operation: its record ends when the stream closes, errors or is
 * cancelled, and `ctx.signal` cancels it. Pulled on demand, so the source's highWaterMark governs.
 */
function observe<C>(
  source: ReadableStream<C>,
  chunk: Schema<C>,
  ctx: Context,
  end: (outcome: Outcome<unknown>) => void,
): ReadableStream<C> {
  const reader = source.getReader();
  const settled = Promise.withResolvers<void>();
  let open = true;
  const finish = (outcome: Outcome<unknown>): boolean => {
    if (!open) return false;
    open = false;
    ctx.signal.removeEventListener("abort", onAbort);
    end(outcome);
    settled.resolve();
    return true;
  };
  const fail = (controller: ReadableStreamDefaultController<C>, error: unknown) => {
    if (!finish(settledBy(ctx, error))) return;
    controller.error(error);
    reader.cancel(error).catch(() => {});
  };
  let onAbort = () => {};
  ctx.owner.run(() => settled.promise).catch(() => {});
  return new ReadableStream<C>(
    {
      start(controller) {
        onAbort = () => fail(controller, ctx.signal.reason);
        if (ctx.signal.aborted) onAbort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
      },
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) return void (finish(succeeded(null)) && controller.close());
          controller.enqueue(await validOutput(chunk, next.value));
        } catch (error) {
          fail(controller, error);
        }
      },
      cancel(reason) {
        finish(interrupted(reason));
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** A handler's output that fails its schema is the handler's fault: `OutputInvalid`, not a violation. */
async function validOutput<T>(schema: Schema<T>, value: unknown): Promise<T> {
  const checked = await validate(schema, value);
  if (checked.kind === "failed") throw new OutputInvalid(checked.error);
  return checked.value;
}

export const asMiddleware =
  <I, O>(guard: Guard<I>): Middleware<I, O> =>
  async (input, ctx, next) => {
    const verdict = await guard(input, ctx);
    if (verdict.kind === "veto") {
      throw new Vetoed({ reason: verdict.reason, vetoCode: verdict.code });
    }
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

const passthrough = jsonSchema({});

/** `ctx.run`: an unregistered `<surface>:run:<name>` operation under `ctx.op`; journaled, not memoized. */
export function runInline<T>(
  ctx: Context,
  name: string,
  ...args: [() => T | Promise<T>] | [RunOptions, () => T | Promise<T>]
): Promise<T> {
  const [opts, fn] = args.length === 1 ? [{}, args[0]] : args;
  const surface = ctx.op?.name.split(":", 1)[0] ?? "host";
  const op = operation(`${surface}:run:${name}`, {
    surface,
    input: passthrough,
    output: passthrough,
  });
  const signal = opts.signal ? AbortSignal.any([ctx.signal, opts.signal]) : ctx.signal;
  return procedure(op, async () => fn())(opts.input, Context.derive(ctx, { signal })) as Promise<T>;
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
