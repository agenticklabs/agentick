import {
  liftMiddleware,
  signalFromVerdict,
  tagInterceptor,
  type CommandRegistry,
} from "@agentick/runtime";
import { pascalOfCommand } from "@agentick/spec";
import type { HandlerVerdict, Middleware, OperationCtx, TreeHandlerCtx } from "@agentick/spec";

/** The input type of the `CommandRegistry` row for `K` (`unknown` if none). */
export type InterceptorInput<K extends string> = K extends keyof CommandRegistry
  ? CommandRegistry[K] extends { input: infer I }
    ? I
    : unknown
  : unknown;
/** The output type of the `CommandRegistry` row for `K` (`unknown` if none). */
export type InterceptorOutput<K extends string> = K extends keyof CommandRegistry
  ? CommandRegistry[K] extends { output: infer O }
    ? O
    : unknown
  : unknown;

/**
 * What a tree `guard` returns: `"proceed"` / `void` admits, `"veto"` denies
 * (terminal `vetoed`), `"defer"` suspends (terminal `deferred`), `{ replace }`
 * short-circuits with a result. The full `HandlerVerdict` carries `reason` /
 * `retryAfter`.
 */
export type GuardDecision<R> =
  | "proceed"
  | "veto"
  | "defer"
  | { readonly replace: R }
  | HandlerVerdict<R>
  | void;

/** `D` narrows the decision; builders bind it as a `const` type parameter so `async () => "proceed"` keeps its literal. */
export type GuardFn<I, R, D extends GuardDecision<R> = GuardDecision<R>> = (
  input: I,
  ctx: TreeHandlerCtx,
) => D | Promise<D>;

/** A tree `transform`: in-path middleware around the op body. */
export type TransformFn<I, R> = (
  input: I,
  next: (input: I) => Promise<R>,
  ctx: TreeHandlerCtx,
) => Promise<R>;

export type TreeInterceptorKind = "guard" | "transform";

/** The handler a tree interceptor of kind `T` on command `K` takes. */
export type TreeInterceptorFn<
  K extends string,
  T extends TreeInterceptorKind,
  D extends GuardDecision<InterceptorOutput<K>> = GuardDecision<InterceptorOutput<K>>,
> = T extends "guard"
  ? GuardFn<InterceptorInput<K>, InterceptorOutput<K>, D>
  : TransformFn<InterceptorInput<K>, InterceptorOutput<K>>;

type AnyMiddleware = Middleware<unknown, unknown, unknown>;
export type AnyTreeInterceptorFn = GuardFn<unknown, unknown> | TransformFn<unknown, unknown>;

/** The op tag (`ctx.op`) a command carries at dispatch: what the registry is keyed by. */
export function interceptorCommandTag(commandName: string): string {
  return pascalOfCommand(commandName);
}

/** An in-path interceptor that calls `latest()` at dispatch, so it always runs the freshest closure. */
export function treeInterceptor(
  kind: TreeInterceptorKind,
  latest: () => AnyTreeInterceptorFn,
  handlerCtx: (operation: OperationCtx) => TreeHandlerCtx,
): AnyMiddleware {
  if (kind === "transform") {
    return tagInterceptor(
      "transform",
      liftMiddleware<unknown, unknown>((input, next, ctx) =>
        (latest() as TransformFn<unknown, unknown>)(input, next, handlerCtx(ctx)),
      ),
    );
  }
  return tagInterceptor(
    "guard",
    liftMiddleware<unknown, unknown>(async (input, next, ctx) => {
      const verdict = toVerdict(
        await (latest() as GuardFn<unknown, unknown>)(input, handlerCtx(ctx)),
      );
      if (verdict.kind === "proceed") return next(input);
      throw signalFromVerdict(verdict);
    }),
  );
}

function toVerdict<R>(decision: GuardDecision<R>): HandlerVerdict<R> {
  if (decision === undefined || decision === "proceed") return { kind: "proceed" };
  if (decision === "veto") return { kind: "veto" };
  if (decision === "defer") return { kind: "defer" };
  if ("kind" in decision) return decision;
  return { kind: "replace", result: decision.replace };
}
