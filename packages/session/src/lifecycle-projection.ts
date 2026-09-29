/**
 * Lifecycle projection wiring — the SESSION is the
 * composition root, so IT registers the forwarders that project the
 * real command-hook lifecycle into the compiler's per-mount dispatch.
 * There is no bespoke lifecycle feed: the retired
 * `CompilerProtocol.notifyLifecycle` (the loop hand-feeding the
 * compiler) is gone, and every `useOn*` event below is a projection
 * of a declared command's hooks.
 *
 * ## The projection map (command hook → lifecycle event)
 *
 *  - `loop:run-execution` `onBefore`/`onAfter` → `execution-start` /
 *    `execution-end` (fire-and-forget, as the old feed was).
 *  - `loop:tick` `onBefore` → `tick-start` — AWAITED in-cascade before
 *    the render (a throw fails the run).
 *  - `loop:tick` `onAfter` → `tick-end` — THE SETTLE. The hook
 *    is an op-scoped `transform` middleware in the command cascade, so
 *    it is AWAITED **before the `loop:tick` terminal resolves** — i.e.
 *    before the loop's `yield* commandEffect` returns and before the
 *    DECIDE (`notifyTickEnd`) runs. A tick-end effect that mutates a
 *    knob is therefore visible to the session's continuation
 *    predicates, exactly as the old in-body settle guaranteed. Skipped
 *    for non-succeeded executor terminals (the old body settled only on
 *    success); a FAILED terminal projects an `error` event
 *    (`phase: "model"`) instead.
 *  - `tool:dispatch` around (`onToolDispatch`) → `tool-start` /
 *    `tool-end` (+ `error` with `phase: "tool"` on a HARD handler
 *    failure). Call-scoped and guard-tagged, so it composes outermost:
 *    a verdict from any guard tier (app, session, tree) reaches its catch
 *    and ends the call `vetoed` / `deferred` / `replaced`. Loop-driven
 *    dispatches only (`context.tickId` present): host-door
 *    `session.tools.dispatch()` calls never produced lifecycle events, and
 *    `LifecycleToolStart.tickId` is required.
 *  - `model:generate[_stream]` `onBefore`/`onAfter` →
 *    `model-generate-start` / `model-generate-end` (fire-and-forget).
 *    BOTH tick paths mint a command: the streaming tick rides
 *    `model:generate_stream`, the non-streaming `fx.run` composes through
 *    `model:generate` — so these fire on either path (the event's `stream`
 *    flag distinguishes them). These are NOT registered on the session's
 *    default executor
 *    instance: the loop may run a per-tick `<Model>`-swapped executor,
 * which is adopter-constructed and outside the session's
 *    interceptor tree. The ONLY seam that reaches whichever executor
 *    instance issues this send's model calls is the tier-4
 *    call-scoped middleware, which the one-fiber spine threads
 *    through every nested `runOperation` — so the session wraps each
 *    `loop.fx.runExecution` in `withCallMiddleware(projection
 *    .callMiddleware, …)`.
 *
 * ## Routing + isolation
 *
 * The loop is an APP-SHARED singleton, so every tier-2 forwarder
 * filters by the identity the hook payload carries (`TickInput.mountId`
 * / `TickResult.sessionId` / `DispatchInput.context.sessionId`) before
 * dispatching to THIS session's mount. The tier-4 model forwarders need
 * no filter — they exist only inside this session's execution fiber.
 * Fire-and-forget dispatches swallow rejections (`NotMounted` during
 * teardown must not float); the awaited tick-start / tick-end
 * dispatches PROPAGATE (a missing mount fails the run — pinned).
 * Handler throws are isolated inside the compiler's dispatch either
 * way.
 */

import {
  hooksToMiddlewares,
  isOperationSignal,
  tagInterceptor,
  type CommandHooks,
  type InterceptorCtx,
  type Middleware,
  type OperationSignal,
} from "@agentick/runtime";
import type {
  DispatchInput,
  DispatchResult,
  ExecutionTerminal,
  LifecycleEvent,
  LifecycleProjectionTarget,
  LifecycleToolEnd,
  LoopExecutorProtocol,
  CompilerProtocol,
  RunExecutionInput,
  TickInput,
  TickResult,
  Unsubscribe,
} from "@agentick/spec";
import { supportsLifecycleProjection, TOOL_NARRATION_FIELD } from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";

export interface LifecycleProjection {
  /**
   * The `tool:dispatch` and `model:generate[_stream]` forwarders, as
   * call-scoped (tier-4) middleware. The session wraps each
   * `loop.fx.runExecution` effect in `withCallMiddleware(projection.callMiddleware, …)`
   * so the projection reaches WHICHEVER executor instance runs a tick.
   */
  readonly callMiddleware: readonly Middleware<unknown, unknown, unknown>[];
  /** Unsubscribe every tier-2 forwarder (the loop's). */
  dispose(): void;
}

export interface WireLifecycleProjectionOptions {
  readonly sessionId: string;
  readonly mountId: string;
  readonly compiler: CompilerProtocol;
  readonly loop: LoopExecutorProtocol;
}

/**
 * Register the session's lifecycle forwarders. Returns `undefined` when
 * the compiler does not expose the `LifecycleProjectionTarget`
 * capability (a compiler with no in-tree lifecycle surface) — the
 * projection is simply absent.
 */
export function wireLifecycleProjection(
  opts: WireLifecycleProjectionOptions,
): LifecycleProjection | undefined {
  const { sessionId, mountId, loop, compiler } = opts;
  if (!supportsLifecycleProjection(compiler)) return undefined;
  const target: LifecycleProjectionTarget = compiler;

  /** Awaited dispatch — a rejection propagates into the command cascade. */
  const settle = (event: LifecycleEvent, ctx: InterceptorCtx): Promise<void> =>
    target.dispatchLifecycle({
      mountId,
      event,
      ctx,
    });
  /** Fire-and-forget dispatch — a rejection (teardown NotMounted) never floats. */
  const notify = (event: LifecycleEvent, ctx: InterceptorCtx): void => {
    void target
      .dispatchLifecycle({
        mountId,
        event,
        ctx,
      })
      .catch(() => {});
  };

  // ── loop forwarders (tier 2 on the app-shared loop; identity-filtered) ──
  const loopHooks = {
    onBeforeLoopRunExecution: (input: RunExecutionInput, ctx: InterceptorCtx): void => {
      if (input.mountId !== mountId) return;
      notify({ kind: "execution-start", executionId: input.executionId }, ctx);
    },
    onAfterLoopRunExecution: (terminal: ExecutionTerminal, ctx: InterceptorCtx): void => {
      if (ctx.sessionId !== sessionId || ctx.executionId === undefined) return;
      notify(
        { kind: "execution-end", executionId: ctx.executionId, outcome: terminal.outcome },
        ctx,
      );
    },
    onBeforeLoopTick: async (input: TickInput, ctx: InterceptorCtx): Promise<void> => {
      if (input.mountId !== mountId) return;
      // AWAITED before the tick body renders — a throw vetoes the tick
      // and fails the run (→ ExecutionError), the pinned behavior of the
      // retired in-body tick-start bridge.
      await settle(
        {
          kind: "tick-start",
          tickId: input.tickId,
          executionId: input.executionId,
        },
        ctx,
      );
    },
    onAfterLoopTick: async (result: TickResult, ctx: InterceptorCtx): Promise<void> => {
      if (result.sessionId !== sessionId) return;
      const terminal = result.executorTerminal;
      if (terminal.outcome === "succeeded") {
        // THE SETTLE (ADR 67 / ADR 89 §4) — awaited in the `loop:tick`
        // command cascade, BEFORE the command terminal resolves → before
        // the loop's DECIDE. Carries this tick's usage (becomes "prior
        // usedTokens" for the next render) + the settled `TickResult`.
        const usage = terminal.result.usage;
        // The tick's stamped cost + model ride the same metadata bag as
        // usage, straight off the `TickResult` the loop settled. Rendered
        // through `omitUndefined` so an unpriced tick's record carries NO
        // `cost` key: absent means unpriced, never zero.
        //
        // `estimate` rides beside `usage` because it answers what `usage`
        // cannot: the provider reports one number for the whole request, and a
        // tree deciding what to render — or what to fold — needs to know how
        // much of it was conversation and how much was tool schema.
        const metadata = omitUndefined({
          usage,
          estimate: terminal.result.estimate,
          cost: result.cost,
          model: result.model,
        });
        await settle(
          {
            kind: "tick-end",
            tickId: result.tickId,
            executionId: result.executionId,
            result,
            ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
          },
          ctx,
        );
        return;
      }
      // No settle for `canceled` / `vetoed` — neither reaches the DECIDE, so
      // there is no decision for a tree effect to influence.
      if (terminal.outcome !== "failed") return;
      notify(
        {
          kind: "error",
          phase: "model",
          error: describeError(terminal.error),
          tickId: result.tickId,
          executionId: result.executionId,
        },
        ctx,
      );
      // A FAILED tick settles too (ADR 99 slice 2): it reaches the DECIDE, so a
      // `useOnTickEnd` effect calling `continueAfterTick()` is what re-issues
      // it — and that has to be awaited before the DECIDE, on the same cascade
      // the success path uses. Handlers discriminate on
      // `result.executorTerminal.outcome`; there is no usage metadata to carry.
      await settle(
        {
          kind: "tick-end",
          tickId: result.tickId,
          executionId: result.executionId,
          result,
        },
        ctx,
      );
    },
  };

  // ── tool forwarder (around `tool:dispatch` — sees failures and verdicts in-path) ──
  const toolHooks = {
    onToolDispatch: async (
      input: DispatchInput,
      next: (input: DispatchInput) => Promise<DispatchResult>,
      ctx: InterceptorCtx,
    ): Promise<DispatchResult> => {
      const c = input.context;
      const tickId = c.tickId;
      if (c.sessionId !== sessionId || tickId === undefined) return next(input);
      const startedAt = Date.now();
      const end = (
        outcome: LifecycleToolEnd["outcome"],
        durationMs: number,
        out?: DispatchResult,
      ): void =>
        notify(
          {
            kind: "tool-end",
            tickId,
            callId: input.toolCallId,
            name: input.name,
            outcome,
            durationMs,
            executionId: c.executionId,
            ...(out?.presentation !== undefined ? { presentation: out.presentation } : {}),
          },
          ctx,
        );
      notify(
        {
          kind: "tool-start",
          tickId,
          callId: input.toolCallId,
          name: input.name,
          via: c.via,
          executionId: c.executionId,
          ...maybeNarration(input.input),
        },
        ctx,
      );
      try {
        const out = await next(input);
        // ADR 70 — a resolved dispatch is a success unless it flags a
        // soft/domain error; HARD failures reject (caught below).
        end(
          out.isError !== true ? "succeeded" : "failed",
          out.durationMs ?? Date.now() - startedAt,
          out,
        );
        return out;
      } catch (err) {
        if (isOperationSignal(err)) {
          end(VERDICT_OUTCOME[err._signal], Date.now() - startedAt);
          throw err;
        }
        end("failed", Date.now() - startedAt);
        notify(
          {
            kind: "error",
            phase: "tool",
            error: describeError(err),
            tickId,
            executionId: c.executionId,
          },
          ctx,
        );
        throw err;
      }
    },
  };

  // ── model forwarders (tier 4 — ride the send's fiber to ANY executor) ──
  const modelHooks = {
    onBeforeModelGenerate: (_input: unknown, ctx: InterceptorCtx): void => {
      notify(modelEvent("model-generate-start", false, ctx), ctx);
    },
    onAfterModelGenerate: (_out: unknown, ctx: InterceptorCtx): void => {
      notify(modelEvent("model-generate-end", false, ctx), ctx);
    },
    onBeforeModelGenerateStream: (_input: unknown, ctx: InterceptorCtx): void => {
      notify(modelEvent("model-generate-start", true, ctx), ctx);
    },
    onAfterModelGenerateStream: (_out: unknown, ctx: InterceptorCtx): void => {
      notify(modelEvent("model-generate-end", true, ctx), ctx);
    },
  };

  // `hooksToMiddlewares` adapts each entry into an op-scoped `transform`
  // middleware (the ADR-83 amendment) — the same adapter the declarative
  // `createApp({ hooks })` fold uses. The configs are cast because the
  // session deliberately types its collaborators as protocols and does
  // not import the packages whose `CommandRegistry` augmentations mint
  // the typed keys; the handlers above are explicitly typed against the
  // spec shapes instead.
  const unsubs: Unsubscribe[] = [];
  for (const mw of hooksToMiddlewares(loopHooks as CommandHooks)) {
    unsubs.push(loop.fx.use(mw));
  }
  const callMiddleware = [
    ...hooksToMiddlewares(toolHooks as unknown as CommandHooks).map((mw) =>
      tagInterceptor("guard", mw),
    ),
    ...hooksToMiddlewares(modelHooks as CommandHooks),
  ];

  return {
    callMiddleware,
    dispose(): void {
      for (const off of unsubs.splice(0)) off();
    },
  };
}

const VERDICT_OUTCOME: Record<OperationSignal["_signal"], LifecycleToolEnd["outcome"]> = {
  veto: "vetoed",
  defer: "deferred",
  replace: "replaced",
};

function modelEvent(
  kind: "model-generate-start" | "model-generate-end",
  stream: boolean,
  ctx: InterceptorCtx,
): LifecycleEvent {
  return {
    kind,
    stream,
    ...(ctx.tickId !== undefined ? { tickId: ctx.tickId } : {}),
    ...(ctx.executionId !== undefined ? { executionId: ctx.executionId } : {}),
  };
}

/** Shape an unknown failure into the `LifecycleError.error` payload. */
function describeError(err: unknown): { name: string; message: string; data?: unknown } {
  if (err instanceof Error) return { name: err.name, message: err.message };
  if (err !== null && typeof err === "object") {
    const tagged = err as { _tag?: unknown; message?: unknown };
    return {
      name: typeof tagged._tag === "string" ? tagged._tag : "Error",
      message: typeof tagged.message === "string" ? tagged.message : String(err),
      data: err,
    };
  }
  return { name: "Error", message: String(err) };
}

/**
 * Read the model's self-narration ({@link TOOL_NARRATION_FIELD}) off a
 * raw tool-call input for the eager tool-start spinner. READ-only — the
 * tool executor is the authority that STRIPS the field before
 * validation. Returns `{}` unless the field is a non-empty string.
 */
function maybeNarration(input: unknown): { narration?: string } {
  if (input === null || typeof input !== "object") return {};
  const value = (input as Record<string, unknown>)[TOOL_NARRATION_FIELD];
  return typeof value === "string" && value.length > 0 ? { narration: value } : {};
}
