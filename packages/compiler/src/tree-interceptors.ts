import { Effect } from "effect";
import {
  deriveHookNames,
  getContext,
  liftMiddleware,
  signalFromVerdict,
  tagInterceptor,
  type AsyncMiddleware,
  type CommandRegistry,
  type RuntimeContext,
} from "@agentick/runtime";
import type { HandlerVerdict, Middleware } from "@agentick/spec";
import { isThenable } from "@agentick/utils";

/** The input type of the `CommandRegistry` row for `K` (`unknown` if none). */
export type InterceptorInput<K extends keyof CommandRegistry & string> =
  CommandRegistry[K] extends { input: infer I } ? I : unknown;
/** The output type of the `CommandRegistry` row for `K` (`unknown` if none). */
export type InterceptorOutput<K extends keyof CommandRegistry & string> =
  CommandRegistry[K] extends { output: infer O } ? O : unknown;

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

export type GuardFn<I, R> = (
  input: I,
  ctx: RuntimeContext,
) => GuardDecision<R> | Promise<GuardDecision<R>>;

export type TreeInterceptorKind = "guard" | "transform";

type AnyMiddleware = Middleware<unknown, unknown, unknown>;

/** The op tag (`ctx.op`) a command carries at dispatch: what the registry is keyed by. */
export function interceptorCommandTag(commandName: string): string {
  return deriveHookNames(commandName)[0].slice("onBefore".length);
}

/** An in-path interceptor that calls `latest()` at dispatch, so it always runs the freshest closure. */
export function treeInterceptor(
  kind: TreeInterceptorKind,
  latest: () => GuardFn<unknown, unknown> | AsyncMiddleware<unknown, unknown>,
): AnyMiddleware {
  return kind === "guard"
    ? guardMiddleware(latest as () => GuardFn<unknown, unknown>)
    : transformMiddleware(latest as () => AsyncMiddleware<unknown, unknown>);
}

function guardMiddleware(latest: () => GuardFn<unknown, unknown>): AnyMiddleware {
  const middleware: AnyMiddleware = (input, next) =>
    Effect.gen(function* () {
      const ctx = yield* getContext;
      const raw = latest()(input, ctx);
      const decision = isThenable(raw)
        ? ((yield* Effect.promise(() => raw)) as GuardDecision<unknown>)
        : (raw as GuardDecision<unknown>);
      const verdict = toVerdict(decision);
      if (verdict.kind === "proceed") return yield* next(input);
      return yield* Effect.fail(signalFromVerdict(verdict));
    });
  return tagInterceptor("guard", middleware);
}

function transformMiddleware(latest: () => AsyncMiddleware<unknown, unknown>): AnyMiddleware {
  return tagInterceptor(
    "transform",
    liftMiddleware<unknown, unknown>((input, next, ctx) => latest()(input, next, ctx)),
  );
}

function toVerdict<R>(decision: GuardDecision<R>): HandlerVerdict<R> {
  if (decision === undefined || decision === "proceed") return { kind: "proceed" };
  if (decision === "veto") return { kind: "veto" };
  if (decision === "defer") return { kind: "defer" };
  if ("kind" in decision) return decision;
  return { kind: "replace", result: decision.replace };
}
