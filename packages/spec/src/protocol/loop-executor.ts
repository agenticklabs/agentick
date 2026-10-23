/**
 * LoopExecutorProtocol — the orchestration harness that runs ONE
 * agent execution.
 *
 * Sits between the session harness (Phase 4e) and the lower-level
 * compiler / executor / tool-executor harnesses. Composes their
 * protocol surfaces into the canonical tick loop:
 *
 *   1. renderTree (compiler)
 *   2. executor.run    (executor)
 *   3. for each toolCall: toolExecutor.dispatch  (tool-executor)
 *   4. stateApplicator.apply* (session harness's apply commands)
 *   5. continuation policy → continue OR stop
 *   6. repeat (bounded by maxTicks)
 *
 * The loop emits per-phase events even though it delegates work to
 * other harnesses. This makes the execution flow auditable from a
 * single subscriber (`surface: "loop"`).
 *
 * @see docs/proposals/v2/blueprint/05-loop-executor.md
 */

import type { InstallerInterceptors } from "./app-extension.js";
import type { HarnessFx } from "./middleware.js";
import type { Effect } from "effect";
import type { CommandOutcome } from "../data/outcomes.js";
import type { ContentBlock } from "../data/content-blocks.js";
import type { OutputSpec } from "../data/declarations.js";
import type { StandardSchemaV1 } from "../data/standard-schema.js";
import type { ToolChoice } from "../data/rendered-tree.js";
import type { SubstrateError } from "../data/errors.js";
import type { ExecutionTarget } from "../data/execution-target.js";
import type { Cost, CostResolver, ModelUsage } from "../data/usage-cost.js";
import type { PromiseView } from "./promise-view.js";
import type {
  ExecutorTerminal,
  LanguageModelExecutionResult,
  LoopStopReason,
  StopCause,
  UsageStats,
} from "../data/execution-result.js";
import type { LoopExecutorError } from "../errors/harnesses.js";
import type { NoModelForExecutionError, StateApplyErrorChannel } from "../errors/lifecycle.js";
import type { ResponseValidationError } from "../errors/remaining.js";
import type { FormatterRef } from "../data/formatter.js";
import type { ExecutorProtocol } from "./executor.js";
import type { RegisteredModel } from "./hook-bridges.js";
import type { CompilerProtocol } from "./compiler.js";
import type { RenderContext } from "./render-context.js";
import type { ToolExecutorProtocol } from "./tool-executor.js";

// ============================================================================
// StateApplicator — structural Pick of session harness apply methods
// ============================================================================

/**
 * The slice of session-harness behavior the loop needs to write its
 * results back into session state.
 *
 * Locked in `17-open-questions.md` (A11) as a structural type, not a
 * separate interface. Until the session harness lands (Phase 4e), the
 * loop accepts any object matching these methods — `@agentick/loop-executor`
 * ships `NoopStateApplicator` for tests and the example app.
 */
/**
 * The Effect-canonical composable surface of the state applicator (ADR 77,
 * the dual-typed edge). The loop reaches `stateApplicator.fx.apply*(...)`
 * to compose the tick's state writes into one fiber tree (Stage 3); the
 * plain Promise methods on {@link StateApplicator} are the derived edge
 * facades ({@link PromiseView} of this).
 *
 * The reference implementer is the session harness, whose `apply*` are
 * `runHarnessProtocol`-backed (a `runPromise` root that would sever the
 * fiber if the loop awaited the facade). These twins are the un-run
 * inners so the write's exit-normalization stays in the loop's fiber.
 * `appendEntry` has no twin — the loop never calls it (interceptor/
 * middleware surface only).
 */
export interface StateApplicatorFx {
  /**
   * Input is the SAME type the Promise facade takes
   * ({@link import("./session-harness.js").ApplyExecutorResultInput}), not a
   * structural copy of it.
   *
   * It used to be a copy, and the copy silently drifted: the facade gained
   * `cost` / `model` and this twin did not. Nothing went red, because the
   * loop forwards them through a SPREAD (`{ ...result, ...omitUndefined({
   * cost, model }) }`) and TypeScript's excess-property check only fires on
   * literal keys. So the declared contract said those fields did not exist
   * while the call site passed them anyway — a session implementer reading
   * this type would have been within their rights to drop money on the
   * floor, and no build would have caught it. Two faces of one call cannot
   * be two declarations.
   */
  applyExecutorResult(
    input: import("./session-harness.js").ApplyExecutorResultInput,
  ): Effect.Effect<void, StateApplyErrorChannel | SubstrateError, never>;

  applyToolResults(
    input: import("./session-harness.js").ApplyToolResultsInput,
  ): Effect.Effect<void, StateApplyErrorChannel | SubstrateError, never>;
}

export interface StateApplicator extends PromiseView<StateApplicatorFx> {
  /**
   * The Effect-canonical composable surface (ADR 77) — `fx.apply*` for
   * in-fiber composition by the loop's `Effect.gen` body.
   */
  readonly fx: StateApplicatorFx;

  // `applyExecutorResult` / `applyToolResults` are derived from
  // `PromiseView<StateApplicatorFx>` — the Promise facades of the
  // Effect-canonical twins ({@link StateApplicatorFx.applyExecutorResult}
  // appends the assistant message with the model's output blocks;
  // `applyToolResults` appends tool message(s) so the next tick's render
  // sees them). The implementer exposes the Effect surface as `.fx`.

  /**
   * Append an arbitrary timeline entry. Used by interceptors / middleware
   * that want to record opaque state changes. No fx twin — off the loop's
   * hot path.
   */
  appendEntry(input: {
    readonly sessionId: string;
    readonly entry: { readonly role: string; readonly content: readonly ContentBlock[] };
  }): Promise<void>;
}

/**
 * Pairing of a tool call with its dispatch result. The loop records
 * one of these per `toolCall` in the executor's result.
 */
export interface LoopToolResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly succeeded: boolean;
  readonly content: readonly ContentBlock[];
  /**
   * Backlog F — the called tool was `internal` (resolved from the session
   * registry). The result inherits it; the session's apply stamps the
   * `tool_result` message `visibility:"internal"` (client-hidden, model-visible).
   */
  readonly internal?: boolean;
  readonly durationMs: number;
  readonly error?: unknown;
}

// ============================================================================
// Inputs / outputs
// ============================================================================

export interface RunExecutionInput {
  readonly executionId: string;
  readonly sessionId: string;
  /**
   * Spawn lineage of the session running this execution (SP5) — ancestor
   * session ids, root-first, empty/absent for a root session. Stamped onto
   * the execution's `EventScope` (via the command scope factory) so every
   * tick / model / tool envelope emitted under this execution is
   * attributable to the sub-agent that produced it.
   */
  readonly spawnPath?: readonly string[];
  /**
   * The client connection this execution was asked from — stamped onto its
   * `EventScope`, so a tool call relayed mid-run can be addressed back to the
   * tab that asked. Absent for a non-wire execution.
   */
  readonly connectionId?: string;
  /** The client this execution serves — stamped onto its `EventScope`. */
  readonly clientId?: string;
  /**
   * Owning principal of the session running this execution (ADR 48) — stamped
   * onto the execution's `EventScope` AND onto the scope handed to the model
   * executor, which is app-level and so has no principal of its own to stamp
   * from. Without it every model delta is a session-named envelope no
   * principal-carved subscription can admit.
   */
  readonly principal?: string;
  /**
   * The execution's ACTOR when it is not the owner (`EventScope.actor`) —
   * stamped onto the execution's and every tick's `EventScope`, from which
   * every nested op (model, tool dispatch, store write) inherits it.
   */
  readonly actor?: string;

  /** Compiler harness whose `mountId` the loop will render each tick. */
  readonly compiler: CompilerProtocol;
  /**
   * Resolve the whole {@link RenderContext} envelope for the CURRENT
   * render (ADR 55) — the session's per-render fact producer. It owns
   * `target` + the injected `models` registry (window today via
   * `effectiveModelInfo`) and later folds further slots (active model,
   * budget, principal) into the returned envelope. Called per tick BEFORE
   * render; the loop threads the result straight into
   * `renderTree({ renderContext })` so `useContextInfo` (and future
   * per-slot readers) see it SYNCHRONOUSLY while producing the IR. The
   * loop stays a dumb conduit — no per-fact knowledge.
   * // TODO(trail-per-tick-model): under #169 the active model is
   * // IR-derived (post-render); a model change then forces a re-render
   * // via the stabilization loop. Today the model is construction-bound
   * // (session.target) so this is stable across ticks.
   */
  readonly resolveRenderContext?: () => RenderContext | undefined;
  readonly mountId: string;

  /**
   * Resolve a tree-declared model ref to its run-ready
   * {@link RegisteredModel} (ADR 56) — symmetric with
   * {@link resolveRenderContext}. The session supplies it, closing over
   * the mount's {@link import("./hook-bridges.js").ModelBridge}. When a
   * tick's IR carries `declarations.model`, the loop resolves
   * `modelRef → RegisteredModel` and runs THAT executor + target for the
   * tick (precedence: tick-IR > send > session). Undefined, or a ref that
   * resolves to `undefined`, falls back to {@link modelExecutor} / {@link target}.
   */
  readonly resolveModel?: (modelRef: string) => RegisteredModel | undefined;

  /**
   * Model-executor harness for the model run — the session default (or the
   * per-send override the session already folded in). Optional: a model-less
   * app/session threads `undefined`, and a tick's IR-declared `<Model>`
   * (resolved via {@link resolveModel}) can still supply the model. When BOTH
   * this and the per-tick resolution are absent, the loop fails the execution
   * with `NoModelForExecutionError`.
   */
  readonly modelExecutor?: ExecutorProtocol<unknown, unknown, LanguageModelExecutionResult>;
  /** Fallback execution target paired with {@link modelExecutor}. Optional (model-less). */
  readonly target?: ExecutionTarget;
  /**
   * App-level pricing seam, threaded from `AppHarnessOptions`. Consulted
   * per tick at settlement and WINS over the resolved target's declared
   * `rates` whenever it returns a value.
   *
   * @see docs/proposals/v2/usage-cost.md §4.3
   */
  readonly costResolver?: CostResolver;

  /** Tool executor harness for dispatch of `result.toolCalls`. */
  readonly toolExecutor: ToolExecutorProtocol;

  /** Where loop writes results back. Phase 4e session harness will implement. */
  readonly stateApplicator: StateApplicator;

  /** Bound on the number of ticks. Required — no implicit default. */
  /**
   * Tick-end forwarding (ADR 53): the session's continuation predicate.
   * `{ kind: "continue" }` keeps the loop ticking even when the model
   * stopped (steering — new input arrived mid-execution); `stop` forces
   * termination; undefined defers to the default policy.
   */
  /**
   * EFFECT-canonical, because this is INTERNAL orchestration: the loop calls
   * it from inside its tick fiber, and the session's implementation appends to
   * the timeline (steer drain) and runs gates. `RuntimeContext` — carrying
   * `tickId` — is ambient ON the fiber, so a Promise-returning callback would
   * run its body outside it and every append underneath would lose the tick.
   * The `Effect.tryPromise` that used to await it did not sever the LOOP's
   * fiber, but the callback's own body had no ambient context, which is the
   * half that mattered.
   */
  readonly notifyTickEnd?: (
    input: import("./session-harness.js").NotifyTickEndInput,
  ) => Effect.Effect<import("./session-harness.js").TickEndForwardDecision, unknown, never>;
  readonly maxTicks: number;

  /**
   * Resume seed (execution-resume.md §3.4): start the tick counter here
   * instead of 0, so a re-driven execution's ticks continue from its last
   * committed tick (`tickIndex` stamps resume at `startTickIndex + 1`).
   * `maxTicks` stays the EXECUTION's total budget — a resumed run gets the
   * remainder, not a fresh allowance — and the terminal's `ticks` reports the
   * execution total for the same reason. Absent = 0 (a fresh execution).
   */
  readonly startTickIndex?: number;

  /**
   * Hard cap on CONSECUTIVE failed ticks (ADR 99 slice 2), sibling of
   * {@link maxTicks}. Counts ticks whose executor terminal is `failed`;
   * resets on the first success. At the cap the loop stops with
   * `stopReason: "executor_failed"` and the LAST failure as `stopCause`,
   * whatever a decide participant asked for.
   *
   * The cap is MECHANISM; how many retries actually happen is policy (the
   * session's `tickFailurePolicy`, folded into the tick-end decision). Both
   * are bounded by this and by `maxTicks`. Default: 3.
   */
  readonly maxConsecutiveFailedTicks?: number;

  /**
   * Concurrency for dispatching a tick's tool calls (ADR 77 Stage 5).
   * `"unbounded"` (default) runs every `result.toolCalls` entry
   * concurrently — results stay in call-order (`Effect.all` preserves
   * order regardless of concurrency); a positive integer caps in-flight
   * dispatches; `1` is sequential. Abort / timeout tears down all
   * in-flight tool fibers.
   */
  readonly toolConcurrency?: number | "unbounded";

  /**
   * Optional execution timeout in milliseconds (ADR 77 Stage 5). NO
   * default — the framework ships the mechanism, not a policy. On expiry
   * the execution structurally aborts (tearing down the in-flight model
   * call / tool handlers via the same signal machinery) and resolves a
   * `canceled` terminal with `stopReason: "timeout"`.
   */
  readonly timeoutMs?: number;

  /** Optional caller abort. The harness also exposes an inbox `halt` message. */
  readonly signal?: AbortSignal;

  /** Optional default formatter for renderTree calls. */
  readonly defaultFormatter?: FormatterRef;

  /** Optional metadata passed through to per-tick lifecycle events. */
  readonly metadata?: Readonly<Record<string, unknown>>;

  /**
   * App/session-level model-narration switch (default `true`). Threaded
   * straight into the per-tick `project` / `run` call so the projector
   * gates injection of the reserved `TOOL_NARRATION_FIELD` (`_summary`)
   * into each model-facing tool schema. `false` disables narration
   * app-wide — the token-cost off-switch. See `ProjectInput.narrate`.
   */
  readonly narrate?: boolean;

  /**
   * When true (and `executor.executeStream` exists + the target's
   * `capabilities.supportsStreaming` is not explicitly false), the
   * loop uses streaming execution and drains every `AdapterDelta`
   * through the run-execution sink as `model` {@link LoopExecutionEvent}s.
   *
   * When false, the loop uses the non-streaming `executor.execute` path
   * and only summary-level events drain to the sink.
   *
   * **Undefined means STREAM.** Streaming is the path every real provider
   * call takes and the only one that emits deltas, so it is the default and
   * `stream: false` is the opt-out. `SessionHarness` still resolves its own
   * richer cascade (`SendInput.stream` > session default > capability
   * default) and passes an explicit value; this default governs a direct
   * loop-executor caller — most often a test harness, which is exactly where
   * silently taking the non-streaming path did damage.
   */
  readonly stream?: boolean;

  /**
   * Send-level structured-output directive (trail-response-format-send).
   * When present, it overlays each tick's compiled `config.responseFormat`
   * — spread LAST, so it wins over both the tree-level
   * `<model responseFormat>` and a per-tick `<Model>`-declared
   * `parameters.responseFormat` (explicit send-level beats ambient
   * tree/model). Threaded straight from `SendInput.responseFormat`; the loop
   * stays a dumb conduit — a generation-time directive only, no parse/validate.
   *
   * @see docs/proposals/v2/three-audiences-plan.md §B
   */
  readonly responseFormat?: import("../data/rendered-tree.js").ResponseFormat;

  /**
   * Send-level structured-output directive (three-audiences-plan §B2 — the
   * live-schema `output` sugar). Carries the LIVE `StandardSchemaV1` (in-process
   * only, same tolerance as this input's other non-serializable refs; `output`
   * never crosses the wire by construction). The loop resolves the delivery
   * strategy at tick 1 ({@link OutputSpec.strategy}: `"auto"` → terminal tool
   * when the tick exposes model tools, else `responseFormat`), injects the
   * synthetic terminal tool or the `responseFormat` overlay, and captures the
   * terminal call's RAW input onto {@link ExecutionRunResult.terminalCapture}.
   * The SESSION validates that raw against the retained schema at result
   * assembly — the loop never validates. Overrides the tree-level
   * {@link OutputDeclaration} (`tickCompiled.declarations.outputs[0]`);
   * explicit-beats-ambient.
   */
  readonly outputSpec?: OutputSpec;

  /**
   * Per-execution tool RESTRICTION (three-audiences-plan §C split, item 3).
   * When present, the loop filters the MERGED model-visible tool list down to
   * tools whose canonical `name` is in this allowlist — applied per tick AFTER
   * the compiler-tools merge + precedence fold, but BEFORE structured-output
   * terminal-tool injection (the terminal tool is loop-owned and exempt). The
   * post-restriction count feeds `"auto"` strategy resolution, so an empty
   * result behaves as `toolsMounted: false`. Absent = no restriction.
   * Threaded straight from `SendInput.allowedTools`; dispatch-door tools are
   * unaffected (this scopes only what the model sees).
   */
  readonly allowedTools?: readonly string[];
}

/**
 * The chunk face of the `loop:run-execution` streaming command
 * (`commandStream`, ADR 51 §2 + ADR 77): the event sink drains each
 * {@link LoopExecutionEvent} as the run produces it. The session passes
 * `(ev) => Effect.sync(() => …stamp+push…)`; the drain-only facade
 * ({@link LoopExecutorProtocol.runExecution}) drains with a no-op sink.
 *
 * Effect-native (`=> Effect<void>`) so the loop composes it IN-FIBER —
 * events are pushed on the run's own fiber with no intermediate queue
 * (backpressure = the caller's sink; in-fiber = synchronous). This is
 * the ONE event channel — there is no parallel push-callback. Bus
 * envelopes still fan out to observability subscribers independently.
 */
export type LoopExecutionSink = (event: LoopExecutionEvent) => Effect.Effect<void>;

/**
 * The chunk type of the `loop:run-execution` streaming command — the
 * events the loop produces as it runs, drained through a
 * {@link LoopExecutionSink}.
 *
 * The session-side consumer stamps the missing context fields (`id`,
 * `sequence`, `timestamp`, `sessionId`, `executionId`, `spawnPath`)
 * when converting into the public `StreamEvent` shape. The loop owns
 * `tick` since it controls tick boundaries.
 */
export type LoopExecutionEvent =
  // Model layer — passthrough of the executor's AdapterDelta stream
  | {
      readonly kind: "model";
      readonly tick: number;
      readonly delta: import("../data/streaming.js").AdapterDelta;
    }
  // Orchestration layer — loop's own lifecycle + tool dispatch lifecycle
  | {
      readonly kind: "tick-start";
      readonly tick: number;
      readonly tickIndex: number;
      /**
       * The index of the failed tick this one re-issues (ADR 99 slice 2).
       * Present iff the preceding tick failed and a decide participant
       * force-continued: nothing was persisted, so this tick renders the same
       * tree over the same timeline and issues an identical model request. A
       * UI collapses the failed attempt off this instead of rendering dead air.
       */
      readonly retryOfTick?: number;
    }
  | {
      readonly kind: "tick-end";
      readonly tick: number;
      readonly tickIndex: number;
      readonly stopReason?: string;
      readonly shouldContinue: boolean;
      readonly usage?: UsageStats;
      /** Stamped at act time. Absent = UNPRICED, never zero. */
      readonly cost?: Cost;
      /** WHICH model produced this tick's usage — cost is not computable without it. */
      readonly model?: Pick<ExecutionTarget, "provider" | "modelId">;
    }
  | {
      readonly kind: "tick";
      readonly tick: number;
      readonly tickIndex: number;
      readonly stopReason: string;
      readonly usage: UsageStats;
      readonly durationMs: number;
      /** Stamped at act time. Absent = UNPRICED, never zero. */
      readonly cost?: Cost;
      /** WHICH model produced this tick's usage — cost is not computable without it. */
      readonly model?: Pick<ExecutionTarget, "provider" | "modelId">;
    }
  | {
      readonly kind: "execution-start";
      readonly tick: 0;
      readonly rootExecutionId?: string;
    }
  | {
      readonly kind: "execution-end";
      readonly tick: number;
      readonly stopReason: string;
      readonly aborted?: boolean;
      readonly error?: { readonly message: string; readonly name: string };
    }
  // Run-level SUMMARY — the execution twin of the per-tick `kind: "tick"`
  // event, feeding the `ExecutionEvent` StreamEvent (`type: "execution"`).
  // Emitted after `execution-end` on any terminal that CARRIES a result
  // (succeeded or canceled-with-partial-work); a failed run has no summary,
  // exactly as a failed tick emits no `"tick"`.
  | {
      readonly kind: "execution";
      readonly tick: number;
      readonly output: readonly ContentBlock[];
      readonly stopReason: string;
      readonly usage: UsageStats;
      readonly durationMs: number;
    }
  | {
      readonly kind: "tool-dispatch-start";
      readonly tick: number;
      readonly callId: string;
      readonly name: string;
      readonly via: "model" | "dispatch";
      /** Backlog F — the called tool is `internal`; see `ToolDispatchStartEvent.internal`. */
      readonly internal?: boolean;
    }
  | {
      readonly kind: "tool-dispatch-end";
      readonly tick: number;
      readonly callId: string;
      readonly name: string;
      readonly outcome: "succeeded" | "failed" | "vetoed" | "aborted";
      readonly durationMs: number;
      readonly internal?: boolean;
      readonly presentation?: import("../data/declarations.js").ToolPresentation;
    }
  | {
      readonly kind: "tool-dispatch";
      readonly tick: number;
      readonly callId: string;
      readonly name: string;
      readonly content: readonly import("../data/content-blocks.js").ContentBlock[];
      readonly succeeded: boolean;
      readonly durationMs: number;
      readonly executedBy?: string;
      readonly isError?: boolean;
      readonly internal?: boolean;
      readonly presentation?: import("../data/declarations.js").ToolPresentation;
      readonly metadata?: Readonly<Record<string, unknown>>;
    };

export interface ExecutionRunResult {
  readonly executionId: string;
  readonly ticks: number;
  /** Flat totals across every model this run touched. Safe to sum; meaningless to price. */
  readonly usage: UsageStats;
  /**
   * Per-model breakdown, keyed `` `${provider}/${modelId}` ``. A run can
   * change model mid-flight (per-tick `<Model>`, a steer, a spawn
   * override), so the flat `usage` above routinely mixes rate tiers and
   * cost is NOT a function of it.
   */
  readonly byModel?: Readonly<Record<string, ModelUsage>>;
  /**
   * Run cost. Absent when the run recorded no usage; `partial` when any
   * tick was unpriced — an unpriced tick never folds in as zero.
   */
  readonly cost?: import("../data/usage-cost.js").CostRollup;
  readonly stopReason: LoopStopReason;
  /** Canonical content stream — concatenated `output` from each tick's executor result. */
  readonly output: readonly ContentBlock[];
  /** Tool dispatch results accumulated across ticks. */
  readonly toolResults: readonly LoopToolResult[];
  /** Optional output extractions (Phase 4f `OutputDeclaration`s; not used in 4d). */
  readonly outputs?: Readonly<Record<string, unknown>>;
  /**
   * The VALIDATED structured-output value (three-audiences-plan §B3 fix #3).
   * The LOOP is the structured-output validation authority — the schema is
   * always in loop scope (the send-level `input.outputSpec.schema` OR the
   * tree-resolved `<Output>` schema). The loop validates the terminal capture
   * (`"tool"` strategy) or the final assistant text (`"responseFormat"`
   * strategy) against that schema and surfaces the validated value here; the
   * session lifts it verbatim onto `SendResult.data`. Present iff an output
   * directive (send-level `output` OR a tree-level `<Output>`) was supplied
   * and validation succeeded; a validation failure fails the execution with a
   * typed `ResponseValidationError` instead (errors over nulls).
   */
  readonly data?: unknown;
  /**
   * RAW capture of the structured-output terminal tool's call
   * (three-audiences-plan §B2 — `"tool"` strategy). Present iff a required
   * terminal tool was called (naturally or via the forced wrap-up tick). Kept
   * alongside {@link data} for observability: {@link data} is the validated
   * value, this is the raw tool input the loop validated. Absent on the
   * `responseFormat` strategy path (the loop validates the final assistant
   * text instead) and when no `output` directive was supplied.
   */
  readonly terminalCapture?: {
    readonly toolName: string;
    /** The terminal tool call's raw, unvalidated input. */
    readonly input: unknown;
  };
  /**
   * WHY the execution stopped badly — see {@link StopCause}.
   *
   * A provider failure does not reject the run: the loop RESOLVES it as a terminal
   * carrying `stopReason: "executor_failed"`, because a turn that reached a
   * provider and was refused is a turn that happened. That resolution used to be
   * lossy — the loop read `executorTerminal.outcome`, mapped it to a stop reason,
   * and dropped the terminal's `error` (or a veto's `reason`) on the same
   * statement. So the ONLY account of a bad turn anywhere in the system was a
   * single word. A caller could not say whether the key was missing, the model name
   * was wrong, the region refused, or a guard said no; neither could the timeline,
   * and neither could a UI rendering either one.
   *
   * Present iff `stopReason` is `"executor_failed"` or `"vetoed"`. Carried in
   * serialized form because every consumer downstream of here is across a wire:
   * `SendResult.stopCause`, `TurnBoundaryEntry.boundary.stopCause`, and whatever a
   * client draws from them.
   */
  readonly stopCause?: StopCause;
}

export interface ExecutionTerminal {
  readonly outcome: CommandOutcome;
  readonly result?: ExecutionRunResult;
  readonly reason?: string;
  readonly error?: LoopExecutorError;
}

// ============================================================================
// Tick types — passed to lifecycle handlers
// ============================================================================

export interface TickInfo {
  readonly executionId: string;
  readonly sessionId: string;
  readonly tickId: string;
  readonly tickIndex: number;
}

/**
 * Input to the `loop:tick` command (ADR 89 §3) — ONE iteration of the tick
 * loop, through SETTLE (render → model → tool → state → tick-end). The loop's
 * `run-execution` body invokes this command per tick and awaits its terminal
 * as the tick barrier; the DECIDE (continuation policy) stays OUT, in the
 * `run-execution` while-loop.
 *
 * Like {@link RunExecutionInput}, this carries LIVE object refs (compiler /
 * modelExecutor / toolExecutor / stateApplicator + the session's per-tick
 * resolvers) and is IN-PROCESS ONLY (ADR 51 §1.2 — never crosses the wire, so
 * the command is `exposure: "internal"`). The hook-relevant identity
 * (`tickId`, `tickIndex`) leads; the refs below are plumbing a hook ignores.
 * `onBeforeLoopTick` receives this input; `onAfterLoopTick` receives the
 * settled {@link TickResult}.
 */
export interface TickInput {
  /** Stable id for this tick (`tick-<id>`) — the hook's clean identity. */
  readonly tickId: string;
  /** 1-based index of this tick within the execution. */
  readonly tickIndex: number;
  /** The execution's tick ceiling. */
  readonly maxTicks: number;

  readonly executionId: string;
  readonly sessionId: string;
  readonly mountId: string;
  /** The client connection this execution serves, inherited from the run. */
  readonly connectionId?: string;
  /** The client this execution serves, inherited from the run. */
  readonly clientId?: string;
  /** Spawn lineage of the session (SP5) — forwarded onto the tick's `EventScope`. */
  readonly spawnPath?: readonly string[];
  /** Owning principal of the session (ADR 48), inherited from the run. */
  readonly principal?: string;
  /** The execution's actor when not the owner, inherited from the run. */
  readonly actor?: string;

  /**
   * Failed ticks immediately PRECEDING this one (ADR 99 slice 2) — the run's
   * counter at tick entry, absent/0 when the last tick succeeded. The tick
   * rolls it into {@link TickResult.consecutiveFailures} and, when non-zero,
   * stamps `retryOfTick` on its `tick-start` event: a non-zero count means the
   * previous tick failed and was force-continued, which is what makes this tick
   * a retry.
   */
  readonly consecutiveFailures?: number;

  /** Compiler harness whose `mountId` this tick renders. */
  readonly compiler: CompilerProtocol;
  /**
   * Fallback model-executor when the tick's IR declares no `<Model>`.
   * Optional: absent for a model-less session. When neither this nor the
   * tick's `<Model>` resolves, the tick fails with `NoModelForExecutionError`.
   */
  readonly modelExecutor?: ExecutorProtocol<unknown, unknown, LanguageModelExecutionResult>;
  /** Fallback execution target paired with {@link modelExecutor}. Optional (model-less). */
  readonly target?: ExecutionTarget;
  /**
   * App-level pricing seam, forwarded from {@link ExecutionRunInput}. It
   * has to reach INTO the tick because the stamp happens where the
   * settled usage and the `<Model>`-resolved target coexist, and that is
   * here — not at the run-level fold.
   *
   * @see docs/proposals/v2/usage-cost.md §4.3
   */
  readonly costResolver?: CostResolver;
  /** Tool executor harness for dispatch of `result.toolCalls`. */
  readonly toolExecutor: ToolExecutorProtocol;
  /** Where the tick writes results back (session `apply*` commands). */
  readonly stateApplicator: StateApplicator;

  /** Per-render fact producer (ADR 55) — called BEFORE render. */
  readonly resolveRenderContext?: () => RenderContext | undefined;
  /** Resolve a tree-declared model ref to its {@link RegisteredModel} (ADR 56). */
  readonly resolveModel?: (modelRef: string) => RegisteredModel | undefined;

  /**
   * The per-execution MERGED abort signal (caller `input.signal` ∪ the
   * per-execution controller) threaded to every in-flight edge (executor
   * model call + tool dispatch), so a mid-tick abort tears the work down now.
   */
  readonly signal?: AbortSignal;
  /** Whether to take the streaming path when the executor supports it. */
  readonly stream?: boolean;
  /**
   * Send-level structured-output directive (trail-response-format-send),
   * forwarded from {@link RunExecutionInput.responseFormat}. Overlaid onto
   * this tick's compiled `config.responseFormat`, spread LAST so an explicit
   * send-level directive wins over tree/model config. See that field.
   */
  readonly responseFormat?: import("../data/rendered-tree.js").ResponseFormat;
  /**
   * Resolved structured-output directive (three-audiences-plan §B2), forwarded
   * from {@link RunExecutionInput.outputSpec} OR derived from this tick's
   * `compiled.declarations.outputs[0]` by the loop (send-level wins). Drives
   * terminal-tool injection / `responseFormat` overlay + terminal capture for
   * this tick. See {@link OutputSpec}.
   */
  readonly outputSpec?: OutputSpec;
  /**
   * Per-execution tool RESTRICTION forwarded from
   * {@link RunExecutionInput.allowedTools}. Filters this tick's merged
   * model-visible tool list before terminal-tool injection. See that field.
   */
  readonly allowedTools?: readonly string[];
  /**
   * Forced tool-choice for THIS tick (three-audiences-plan §B2 wrap-up rung).
   * Spread LAST into the tick's compiled `config.toolChoice` — the loop sets
   * `{ tool: <terminal> }` on the single forced wrap-up tick when a required
   * terminal tool went uncalled. A hard provider guarantee (the model cannot
   * respond without calling it); the terminal tick by construction.
   */
  readonly toolChoice?: ToolChoice;
  /** Model-narration switch (default `true`) threaded into `project` / `run`. */
  readonly narrate?: boolean;
  /** Concurrency for this tick's tool-call dispatch (default `"unbounded"`). */
  readonly toolConcurrency?: number | "unbounded";
  /**
   * The run-execution event sink, threaded down from the enclosing
   * `loop:run-execution` command (the ONE channel — same
   * {@link LoopExecutionSink} the run body emits through). The tick body
   * emits its per-tick events (`tick-start`, `model` deltas, tool-dispatch
   * lifecycle) through it, IN ORDER, in the run's fiber. Always supplied
   * (the run body holds a real sink even on the drain-only facade path,
   * where it is a no-op).
   */
  readonly emit: LoopExecutionSink;
}

export interface TickResult extends TickInfo {
  /** The executor's terminal for this tick. */
  readonly executorTerminal: ExecutorTerminal<LanguageModelExecutionResult>;
  /** Tool dispatch results from this tick. */
  readonly toolResults: readonly LoopToolResult[];
  /**
   * The model this tick ACTUALLY ran against, after the `<Model>` cascade
   * (per-tick IR > per-send > session default). Threaded out of the tick
   * body rather than re-derived by the caller: re-running the cascade at
   * settlement could disagree with what was called, and a cost attributed
   * to the wrong model is worse than no attribution.
   */
  readonly model?: Pick<ExecutionTarget, "provider" | "modelId">;
  /**
   * This tick's cost, priced ONCE here — where the settled usage and the
   * resolved target coexist — and never recomputed. That is the whole
   * mechanism protecting past records from a future price change.
   *
   * Absent means the tick was UNPRICED (no resolver verdict, no declared
   * rates). It never means free.
   *
   * @see docs/proposals/v2/usage-cost.md §5
   */
  readonly cost?: Cost;
  /**
   * Whether the loop will continue past this tick (subject to lifecycle
   * handler verdicts that may override).
   */
  readonly shouldContinue: boolean;
  /**
   * The names of the tools this tick showed the model: after any allowlist,
   * before a structured-output terminal tool. What an out-of-tick request has
   * to show the model to share this tick's cache prefix, since a provider's
   * cache keys on the tools ahead of the conversation.
   */
  readonly advertisedTools?: readonly string[];
  /**
   * Consecutive failed ticks INCLUDING this one — 0 whenever the executor
   * terminal succeeded (ADR 99 slice 2). Every decide participant reads its
   * own retry budget off this rather than keeping private per-execution state
   * that a fork, a restore, or a second participant would desynchronize.
   */
  readonly consecutiveFailures: number;
  readonly stopReason?: LoopStopReason;
  /**
   * The resolved structured-output delivery strategy for this tick (§B2), set
   * by the tick body when an {@link OutputSpec} is in play. The run-execution
   * continuation reads it to decide whether a missed terminal call warrants the
   * forced wrap-up tick (`"tool"` only).
   */
  readonly terminalStrategy?: "tool" | "responseFormat";
  /**
   * Resolved terminal-tool NAME for this tick (§B2), set whenever the
   * `"tool"` strategy is in play (captured or not). The run-execution
   * continuation reads it to force the wrap-up tick's `toolChoice: { tool }`.
   */
  readonly terminalToolName?: string;
  /**
   * RAW capture of the terminal tool's call on THIS tick (§B2, `"tool"`
   * strategy). Set when the model called the terminal tool; the run-execution
   * continuation lifts it onto {@link ExecutionRunResult.terminalCapture} and
   * forces a steer-proof stop.
   */
  readonly terminalCapture?: {
    readonly toolName: string;
    readonly input: unknown;
  };
  /**
   * The RESOLVED structured-output schema for this tick (three-audiences-plan
   * §B3 fix #3) — the send-level `input.outputSpec.schema` OR the tree-resolved
   * `<Output>` schema (send-level wins). Set by the tick body whenever an
   * {@link OutputSpec} is in play. The run-execution continuation lifts it to
   * validate the captured value / final text loop-side (the loop is the
   * validation authority) and surface the validated value on
   * {@link ExecutionRunResult.data}. Live `StandardSchemaV1`; `loop:tick` is
   * `exposure: "internal"` (never crosses the wire), so carrying it is legal.
   */
  readonly resolvedOutputSchema?: StandardSchemaV1;
}

/**
 * Decision returned by `onTickEnd` lifecycle handlers. The loop merges
 * verdicts per the standard handler-verdict rules
 * (`veto > replace > defer > proceed`).
 */
export type TickEndDecision =
  | { readonly kind: "continue" }
  | { readonly kind: "stop"; readonly reason?: string }
  | undefined;

// ============================================================================
// Errors
// ============================================================================

/** Migrated to class hierarchy (ADR 41). Re-exports from `../errors/harnesses.js`. */
export {
  ExecutionError,
  LoopCanceledError,
  LoopExecutorError,
  type LoopExecutorErrorChannel,
  MaxTicksExceeded,
  TickError,
} from "../errors/harnesses.js";

// ============================================================================
// Protocol
// ============================================================================

/**
 * The loop executor's **canonical** composable surface: the Effect twins
 * of its operations (ADR 77, the dual-typed edge). The session harness
 * reaches `loop.fx.runExecution(input, sink)` to compose an execution into
 * one fiber tree (Stage 3) AND drain its events through `sink`; the plain
 * Promise method on {@link LoopExecutorProtocol} is the drain-only facade
 * (the `commandStream` `run` face — a no-op sink), `runHarnessProtocol` at
 * the boundary.
 *
 * `loop:run-execution` is a STREAMING command (`commandStream`, ADR 51 §2):
 * its chunks ARE the {@link LoopExecutionEvent}s. `fx` is the `commandStream`
 * `fx` face (the sink-fold twin) — an in-fiber caller composes it with
 * `yield*` and receives events through the sink on the SAME fiber. The input
 * still carries live object refs (ADR 51 §1.2, in-process only), so the verb
 * is `exposure: "internal"`.
 */
export interface LoopExecutorFx extends HarnessFx {
  /**
   * Run one agent execution from start to terminal, draining each
   * {@link LoopExecutionEvent} through `sink` in order, in the caller's
   * fiber (the `commandStream` `fx` sink-fold face). The terminal envelope
   * carries the outcome (succeeded / failed / canceled / vetoed); the
   * `result` field carries the assembled `ExecutionRunResult` on success.
   * Substrate/loop failures inhabit the `E` channel; non-success outcomes
   * ride the success channel as the terminal. A model-less execution that
   * resolves no effective model at the tick boundary fails the `E` channel
   * with {@link NoModelForExecutionError} (surfaced unwrapped, not folded into
   * `ExecutionError`).
   */
  runExecution(
    input: RunExecutionInput,
    sink: LoopExecutionSink,
  ): Effect.Effect<
    ExecutionTerminal,
    LoopExecutorError | SubstrateError | NoModelForExecutionError | ResponseValidationError,
    never
  >;
}

/**
 * Methods every loop executor MUST provide. Promise-typed at the public
 * surface (matching the other harness protocols). Implementations
 * wrap their bodies with `runHarnessProtocol(Effect.suspend(...))`.
 *
 * `runExecution` is the drain-only Promise facade — the `commandStream`
 * `run` face (drives the SAME operation with a no-op sink, returning only
 * the settled terminal). A caller that wants the events consumes
 * `loop.fx.runExecution(input, sink)`; the concrete harness exposes the
 * Effect surface as `loop.fx`.
 *
 * @throws {LoopExecutorError}
 */
export interface LoopExecutorProtocol {
  /**
   * The Effect-canonical composable surface (ADR 77) — `fx.runExecution`
   * for in-fiber composition by the session harness. On the protocol so a
   * protocol-typed ref composes without severing the fiber.
   */
  readonly fx: LoopExecutorFx;

  /**
   * Drain-only Promise facade — run one execution to its terminal,
   * dropping the event stream (the `commandStream` `run` face, a no-op
   * sink). A caller that wants the events uses {@link LoopExecutorFx.runExecution}
   * with a real {@link LoopExecutionSink}.
   */
  runExecution(input: RunExecutionInput): Promise<ExecutionTerminal>;

  /**
   * Abort the named execution. The in-flight `runExecution` for this
   * id MUST terminate with `outcome: "canceled"`. No-op for unknown
   * ids.
   */
  abort(input: { readonly executionId: string; readonly reason?: string }): Promise<void>;
}

// ============================================================================
// LoopExecutorFactory — deferred construction with shared substrate
// ============================================================================

/**
 * Substrate dependencies a `LoopExecutorProtocol` is constructed with.
 * Mirrors the args every `BaseHarness` subclass takes.
 *
 */
export interface LoopExecutorFactoryDeps {
  /**
   * The host's interceptor cascade, in the SAME nested shape a
   * {@link InstallerInterceptors} handle takes — so `inheritedFrom(deps)` from
   * `@agentick/runtime` spreads it straight into your harness options.
   *
   * Absent before this existed, which meant a factory-built harness received no
   * app hooks, no guards, and no telemetry enrichment — silently, since the
   * harness still worked.
   */
  readonly interceptors?: InstallerInterceptors;
  readonly scopeId: string;
  readonly journal: import("./journal.js").OperationJournal;
  readonly bus: import("./bus.js").EventBus;
  readonly inbox: import("./inbox.js").MessageInbox;
}

/**
 * Deferred-construction form of `LoopExecutorProtocol`. Parent harnesses
 * (`AppHarness`) call this factory with their own substrate so the
 * loop's events flow through the shared bus/journal.
 *
 * `deps` is OPTIONAL: a parent harness passes its substrate so the loop's
 * events flow on the shared bus/journal, while a STANDALONE caller (a test, a
 * REPL, an adopter probing their callbacks before wiring an app) calls the
 * factory bare and gets a private local substrate. Same convention as
 * {@link ExecutorFactory}.
 *
 * Marker symbol `loopExecutorFactory` disambiguates a factory from a
 * pre-constructed instance.
 */
export interface LoopExecutorFactory {
  readonly loopExecutorFactory: true;
  (deps?: LoopExecutorFactoryDeps): LoopExecutorProtocol;
}

/** Type guard. */
export function isLoopExecutorFactory(v: unknown): v is LoopExecutorFactory {
  return (
    typeof v === "function" && (v as { loopExecutorFactory?: unknown }).loopExecutorFactory === true
  );
}
