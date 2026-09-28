/**
 * `session.model` — the session's default model and the session-scoped
 * interceptors on the model call (ADR 89 §2). The interceptors ride the
 * tier-4 call-middleware seam around every send, not an executor instance,
 * so they reach whichever model answers a step and survive every swap.
 */

import { Effect } from "effect";

import {
  deriveHookNames,
  getContext,
  liftMiddleware,
  signalFromVerdict,
  tagInterceptor,
  type AsyncMiddleware,
  type Middleware,
  type RuntimeContext,
  type Unsubscribe,
} from "@agentick/runtime";
import type {
  ExecutionTarget,
  ExecutorProtocol,
  HandlerVerdict,
  LanguageModelExecutionResult,
  ModelSource,
  RegisteredModel,
} from "@agentick/spec";

type ModelExecutor = ExecutorProtocol<unknown, unknown, LanguageModelExecutionResult>;

/** The `session:set-model` command input: the new session default, already realized. */
export interface SetModelInput {
  readonly modelExecutor: ModelExecutor;
  readonly target: ExecutionTarget;
}

export interface ModelSelectionHandle {
  /** The session default, or `undefined` on a model-less session. */
  readonly current: RegisteredModel | undefined;
  /**
   * Replace the session default from the next send on. An adapter is realized
   * on the app's substrate; the replaced one is released. Journaled and
   * vetoable through `session:set-model` (`onBeforeSessionSetModel`).
   */
  setModel(model: ModelSource): Promise<void>;
  /**
   * A session-scoped `transform` on `model:generate[_stream]`, whichever
   * model answers. Returns an {@link Unsubscribe}.
   */
  use(mw: AsyncMiddleware): Unsubscribe;
  /**
   * A session-scoped `guard` on `model:generate[_stream]` — a cost ceiling,
   * a safety veto, a replay `replace`. Returns an {@link Unsubscribe}.
   */
  guard<I = unknown, R = unknown>(
    decide: (
      input: I,
      ctx: RuntimeContext,
    ) => HandlerVerdict<R> | void | Promise<HandlerVerdict<R> | void>,
  ): Unsubscribe;
}

export interface ModelFacadeHost {
  readonly getDefault: () => RegisteredModel | undefined;
  readonly setDefault: (model: ModelSource) => Promise<void>;
}

// ── op-scoping ──────────────────────────────────────────────────────
//
// A `runOperation` op stamps `ctx.op` with the PascalCase hook suffix
// (`deriveHookNames("model:command:generate")[0]` → `onBeforeModelGenerate`
// → `ModelGenerate`) — the same value `scopeToCommand` / the declarative
// hook fold compare against. Derive the two model-call op tags from the
// canonical op names so the facade never hardcodes the Pascal strings.
const GENERATE_OP = deriveHookNames("model:command:generate")[0].slice("onBefore".length);
const GENERATE_STREAM_OP = deriveHookNames("model:command:generate_stream")[0].slice(
  "onBefore".length,
);

/** True when the ambient op is one of the model-call commands (ADR 89 §1). */
const isModelGenerateOp = (op: string | undefined): boolean =>
  op === GENERATE_OP || op === GENERATE_STREAM_OP;

function isThenable(value: unknown): value is Promise<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export class SessionModelFacade implements ModelSelectionHandle {
  private readonly host: ModelFacadeHost;
  private readonly interceptors: Middleware<unknown, unknown, unknown>[] = [];

  constructor(host: ModelFacadeHost) {
    this.host = host;
  }

  get current(): RegisteredModel | undefined {
    return this.host.getDefault();
  }

  setModel(model: ModelSource): Promise<void> {
    return this.host.setDefault(model);
  }

  use(mw: AsyncMiddleware): Unsubscribe {
    const scoped: AsyncMiddleware = (input, next, ctx) =>
      isModelGenerateOp(ctx.op) ? mw(input, next, ctx) : next(input);
    return this.push(tagInterceptor("transform", liftMiddleware(scoped)));
  }

  guard<I = unknown, R = unknown>(
    decide: (
      input: I,
      ctx: RuntimeContext,
    ) => HandlerVerdict<R> | void | Promise<HandlerVerdict<R> | void>,
  ): Unsubscribe {
    const mw: Middleware<unknown, unknown, unknown> = (input, next) =>
      Effect.gen(function* () {
        const ctx = yield* getContext;
        if (!isModelGenerateOp(ctx.op)) return yield* next(input);
        const raw = decide(input as I, ctx);
        const verdict =
          (isThenable(raw)
            ? ((yield* Effect.promise(() => raw)) as HandlerVerdict<R> | void)
            : (raw as HandlerVerdict<R> | void)) ?? ({ kind: "proceed" } as const);
        if (verdict.kind === "proceed") return yield* next(input);
        // Raise the control-signal on the failure channel — `runOperation`'s
        // settle maps it to the matching terminal (vetoed / replaced /
        // deferred). Because the interceptor is `guard`-tagged it composes
        // OUTERMOST, so no transform can swallow the veto.
        return yield* Effect.fail(signalFromVerdict(verdict));
      });
    return this.push(tagInterceptor("guard", mw));
  }

  /**
   * Snapshot of the session-scoped model interceptors, for the session to
   * fold into the tier-4 `withCallMiddleware(...)` list per send. A copy so
   * a mid-send registration/unsubscribe can't mutate the in-flight list.
   */
  callMiddleware(): readonly Middleware<unknown, unknown, unknown>[] {
    return this.interceptors.slice();
  }

  private push(mw: Middleware<unknown, unknown, unknown>): Unsubscribe {
    this.interceptors.push(mw);
    let live = true;
    return () => {
      if (!live) return;
      live = false;
      const idx = this.interceptors.indexOf(mw);
      if (idx >= 0) this.interceptors.splice(idx, 1);
    };
  }
}

// ── SessionHarnessProtocol augmentation (ADR 27 pattern) ────────────
//
// `session.model` is intrinsic session functionality (not an optional
// harness), so the session package itself augments the protocol's session
// surface with the facade slot — the same module-augmentation move the
// built-in harness packages (knobs / timeline / gates) use for their
// session-level handles.
declare module "@agentick/spec" {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface SessionHarnessProtocol<P> {
    /** The session's default model and model-call interceptors (ADR 89 §2). */
    readonly model: ModelSelectionHandle;
  }
}
