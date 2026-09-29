/**
 * `useCommandInterceptor` — the generic, typed tree-side interceptor
 * registrar. A component registers a REAL, IN-PATH interceptor
 * (`guard` / `transform`) on ANY framework command, closing over its
 * latest render state via a ref. This is the primitive the named hooks
 * (`useGuardToolDispatch`, `useTransformToolDispatch`,
 * `useTransformModelInput`) are one-line typed aliases over — derivation,
 * not enumeration, so a package that augments the `CommandRegistry` with a
 * new command is AUTOMATICALLY tree-hookable with full types, zero new
 * React code.
 *
 * ## THE DISCIPLINE — this runs IN the operation's critical path
 *
 * A `guard` / `transform` registered here is **awaited inside the command's
 * cascade**, before (guard) or around (transform) the op body — NOT the
 * fire-and-forget `observe` posture of the `useOn*` family. So it MUST
 * decide **promptly** from captured render state, or `defer` cleanly — it
 * **cannot hang** the operation. Concretely:
 *
 *   - **decide fast** — read the ref's state and return a verdict / reshaped
 *     input synchronously (the common case: `blocked ? "veto" : "proceed"`).
 *   - **defer, don't stall** — need a human? return `"defer"` (→ the
 *     `deferred` terminal, caller retries) OR `await` an elicitation confirm
 *     and map the reply to `"proceed"` / `"veto"` (the `<ToolGate>`
 *     confirm-dialog pattern — the guard suspends the op on a bounded,
 *     abortable elicitation, never an open-ended wait).
 *   - **observe elsewhere** — pure side-effects (spinners, logging) belong
 *     on `useOnToolStart` / `useOnModelGenerateStart` / … , which project
 *     the SAME commands' hooks fire-and-forget and never sit in the path.
 *
 * The exact same discipline a programmatic `harness.guard(...)` /
 * `session.model.use(...)` interceptor carries — the tree is just declaring
 * it.
 *
 * ## Typing — off the `CommandRegistry` augmentation
 *
 * `commandName` is a typed union of `CommandRegistry` keys; the callback's
 * input/output types FLOW from that command's registry row (a `guard` sees
 * the typed input; a `transform`'s middleware is typed to the row's
 * input→output). An escape hatch (`string & {}` + `unknown` typing) keeps
 * dynamic / not-yet-augmented names reachable, per the open-union
 * precedent.
 */

import { useEffect, useRef } from "react";
import type { AsyncMiddleware, CommandRegistry } from "@agentick/runtime";
import {
  interceptorCommandTag,
  treeInterceptor,
  type GuardDecision,
  type GuardFn,
  type InterceptorInput,
  type InterceptorOutput,
} from "@agentick/compiler";
import { useCommandInterceptorRegistry } from "../interceptor-context.js";

export type { GuardDecision, GuardFn, InterceptorInput, InterceptorOutput };

// ── the hook ────────────────────────────────────────────────────────

/**
 * Register a `guard` on `commandName` — a decider run BEFORE the op body
 * that admits / denies / defers / replaces it, from the component's latest
 * render state.
 */
export function useCommandInterceptor<K extends keyof CommandRegistry & string>(
  commandName: K,
  kind: "guard",
  decide: GuardFn<InterceptorInput<K>, InterceptorOutput<K>>,
): void;
/**
 * Register a `transform` on `commandName` — an in-path middleware
 * (`(input, next, ctx) => output`) that reshapes the op's input and/or
 * output around the body, from render state.
 */
export function useCommandInterceptor<K extends keyof CommandRegistry & string>(
  commandName: K,
  kind: "transform",
  fn: AsyncMiddleware<InterceptorInput<K>, InterceptorOutput<K>>,
): void;
/**
 * Escape hatch — a dynamic / not-yet-augmented command name. Input/output
 * are `unknown`; you narrow inside the callback (the open-union precedent).
 */
export function useCommandInterceptor(
  commandName: string & {},
  kind: "guard" | "transform",
  fn: GuardFn<unknown, unknown> | AsyncMiddleware<unknown, unknown>,
): void;
export function useCommandInterceptor(
  commandName: string,
  kind: "guard" | "transform",
  fn: GuardFn<unknown, unknown> | AsyncMiddleware<unknown, unknown>,
): void {
  const registry = useCommandInterceptorRegistry();
  // Ref-freshness: the middleware reads `ref.current` at DISPATCH, so a
  // re-render swaps the closed-over state without re-registering — the guard
  // always sees the LATEST render (the same move `useOnToolEnd` makes).
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(
    () =>
      registry.register(
        interceptorCommandTag(commandName),
        treeInterceptor(kind, () => ref.current),
      ),
    [registry, commandName, kind],
  );
}
