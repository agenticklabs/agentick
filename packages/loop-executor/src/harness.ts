/**
 * `LoopExecutorHarness` — reference implementation of
 * `LoopExecutorProtocol`.
 *
 * Inherits `BaseHarness<"loop">` for the full phase contract + FiberRef
 * scope + lazy delta emission. Implements the canonical tick loop:
 *
 *   1. compiler.renderTree(mountId) → RenderedTree
 *   2. executor.run(tree, target)     → ExecutorTerminal
 *   3. for each toolCall in terminal.result.toolCalls:
 *        toolExecutor.dispatch(...) → ToolDispatchResult
 *   4. stateApplicator.applyExecutorResult + applyToolResults
 *   5. the `loop:tick` command terminal settles (`onAfterLoopTick` runs
 *      in-cascade — the session's tick-end forwarder settles the tree +
 *      `useOnTickEnd` there) THEN session.notifyTickEnd (the
 *      continuation decision). The loop builds a typed
 *      `TickResult`, then folds the session's `TickEndForwardDecision`
 *      into its two-tier resolution (stop-force > continue-force >
 *      abstain), bounded by maxTicks.
 *   6. loop
 *
 * ## The tick is a command (`loop:tick`)
 *
 * Steps 1–4 are the body of a `loop:tick` command declared on THIS harness
 * (constructor `this.command`, reached in-fiber via `this.commandEffect` —
 * see {@link tickBody}). Wrapping the tick round mints `onBeforeLoopTick` /
 * `onAfterLoopTick` and emits phases like every other op. The DECIDE (the
 * continuation decision — notifyTickEnd fold / maxTicks) stays OUT of the
 * command, in the `run-execution` while-continuation: **settle is IN (an
 * in-cascade `onAfterLoopTick` hook), decide is OUT.** The command's
 * terminal IS the tick barrier the loop awaits — the next tick starts only
 * after this one settles.
 *
 * `loop:tick` lives on the LOOP harness (the loop OWNS tick orchestration),
 * NOT the model executor (which owns the single model call, `model:generate`).
 *
 * ## Lifecycle is the projected command-hook system
 *
 * The loop feeds NO lifecycle store. The React `useOn*` hooks are a
 * projection the SESSION wires: forwarders on this harness's
 * `onBefore/AfterLoopRunExecution` + `onBefore/AfterLoopTick` hooks (and
 * the tool executor's `tool:dispatch`, the model executor's
 * `model:generate[_stream]`) route the command lifecycle into the
 * compiler's per-mount dispatch. The retired `notifyLifecycle` bridge —
 * the loop hand-feeding the compiler — is gone; the loop knows nothing
 * about the compiler's observation layer.
 *
 * ## The fiber spine
 *
 * `runExecutionBody` is ONE `Effect.gen` fiber. Every downstream harness
 * call composes in-fiber via its `.fx` twin (`yield* compiler.fx
 * .renderTree(...)`, `executor.fx.run(...)`, `toolExecutor.fx.dispatch
 * (...)`, `stateApplicator.fx.apply*(...)`) — no `runPromise` root between
 * boundaries, so telemetry/interruption propagate through the whole tree.
 * There is NO Promise boundary left on this path: the session's
 * `notifyTickEnd` bridge is Effect-canonical too, composed directly. It used
 * to be awaited through `Effect.tryPromise`, which did not sever THIS fiber
 * but ran the callback's body outside it — so the timeline appends underneath
 * it (the steer drain) lost the ambient `tickId`. The genuine external-I/O
 * boundaries (`adapter.execute`, the user tool handler) live INSIDE the
 * executor / tool-executor, not here.
 *
 * Per-phase events on `surface: "loop"` give a single subscriber the
 * full execution flow without having to compose four other harnesses'
 * events.
 */

import { Effect, Either } from "effect";

import {
  BaseHarness,
  type Middleware,
  type StreamCommand,
  runHarnessProtocol,
  withContext,
} from "@agentick/runtime";
import type {
  ReconcileDiagnostic,
  RegisteredModel,
  TerminalEvent,
  ContentBlock,
  ExecutionRunResult,
  ExecutionTarget,
  ExecutionTerminal,
  ExecutorTerminal,
  LanguageModelExecutionResult,
  LanguageModelStopReason,
  LoopStopReason,
  LoopExecutionEvent,
  LoopExecutorError,
  LoopExecutorFx,
  LoopExecutorProtocol,
  LoopToolResult,
  MessageEnvelope,
  MessageHandlerError,
  EventBus,
  MessageInbox,
  Operation,
  OperationJournal,
  OutputSpec,
  RunExecutionInput,
  StopCause,
  SpecConfig,
  StructuredOutputCapture,
  TickInput,
  TickResult,
  ToolCall,
  ToolDeclaration,
  ToolInfo,
  RenderedTree,
  UsageRollup,
  UsageStats,
  AdapterDelta,
} from "@agentick/spec";
import {
  ExecutionError,
  HandlerError,
  MultipleStructuredOutputs,
  DeclaredModelUnresolvedError,
  ModelRealizerMissingError,
  NoModelForExecutionError,
  NormalizationFailed,
  ProjectionFailed,
  ProviderAborted,
  ProviderRejected,
  ResponseValidationError,
  StructuredOutputIncomplete,
  TerminalToolNameCollision,
  isExecuteError,
  DEFAULT_TERMINAL_TOOL_NAME,
  foldUsageRollup,
  resolveAutoStrategy,
  resolveTickCost,
  responseFormatDirective,
  terminalToolDeclaration,
  toRegistration,
  validateStructuredOutput,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { StreamedBlockTimes } from "./block-times.js";
import { mergeAbortSignals, omitUndefined, pick, reasonOf } from "@agentick/utils";

// ADR 80/83 — light up the execution-lifecycle verb. `loop:run-execution`
// is a STREAMING command (`this.commandStream`, see the constructor): its
// chunks ARE the `LoopExecutionEvent`s the run produces. Typing it here mints
// `onBeforeLoopRunExecution` / `onAfterLoopRunExecution` (boundary hooks) AND
// — because the entry carries a `chunk` field — the per-chunk
// `onLoopRunExecutionChunk` interceptor (ADR 80 Phase 2), a free observe/
// transform tap over the execution event stream. Input is the execution
// request; output the settled `ExecutionTerminal`; chunk the event union.
// ADR 89 §3 — the per-tick round is `loop:tick`, a command on the LOOP
// harness (declared in the constructor via `this.command`, reached in-fiber
// via `this.commandEffect`). Typing it here mints `onBeforeLoopTick` (over
// `TickInput`) / `onAfterLoopTick` (over the settled `TickResult`). Input is
// the per-tick context (identity + live refs); output the settled tick
// outcome. Like `run-execution`, `TickInput` carries live object refs so the
// verb is `exposure: "internal"` (never inbox/wire-addressable).
declare module "@agentick/runtime" {
  interface CommandRegistry {
    "loop:run-execution": {
      input: RunExecutionInput;
      output: ExecutionTerminal;
      chunk: LoopExecutionEvent;
    };
    "loop:tick": { input: TickInput; output: TickResult };
  }
}

// ============================================================================
// Internal types
// ============================================================================

interface InFlightEntry {
  readonly executionId: string;
  /**
   * Per-execution abort controller (structured cancellation). `abort()` fires it; its signal is merged with the
   * caller's `input.signal` and threaded to the executor + tool dispatch,
   * so an in-flight model call / tool handler is torn down IMMEDIATELY
   * rather than at the next tick boundary. The executor turns the signal
   * into real Effect fiber interruption of the provider call.
   */
  readonly controller: AbortController;
  /**
   * Execution-timeout timer. Fires the controller + sets the
   * aborted map after `input.timeoutMs`; cleared on every exit via
   * `Effect.ensuring`. Absent when no timeout was requested.
   */
  readonly timer?: ReturnType<typeof setTimeout>;
  abortReason?: string;
  /** The last step's resolved model — what the next step's first render assumes. */
  model?: RegisteredModel;
}

interface TickAccumulator {
  ticks: number;
  output: ContentBlock[];
  toolResults: LoopToolResult[];
  /**
   * Flat totals + per-model breakdown + cost, folded ONCE per tick by
   * spec's canonical {@link foldUsageRollup}.
   *
   * One fold, not two: the flat `usage` the run result must always carry
   * IS `rollup.usage`, so the flat total and the per-model partition can
   * never disagree. Absent until a tick reports usage — a run that
   * recorded none has no rollup, and therefore no cost, rather than a
   * fabricated zero.
   */
  rollup?: UsageRollup;
  lastStopReason?: LanguageModelStopReason;
}

function zeroUsage(): UsageStats {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

/** See {@link RunExecutionInput.maxConsecutiveFailedTicks}. */
const DEFAULT_MAX_CONSECUTIVE_FAILED_TICKS = 3;

// ============================================================================
// LoopExecutorHarness
// ============================================================================

/**
 * Construction options for {@link LoopExecutorHarness}. Minimal today — the
 * loop takes its substrate positionally; this carries the resolved
 * interceptor snapshot (the app-shared spine folds the APP's layer here).
 */
export interface LoopExecutorHarnessOptions {
  /**
   * Resolved interceptor snapshot — the
   * app's resolved interceptors (guards, `.use` transforms, AND declarative
   * `createApp({ hooks })` adapted to op-scoped middleware), folded in at
   * construction and forwarded to {@link BaseHarness}. Defaults to `[]`.
   */
  readonly inheritedInterceptors?: readonly Middleware<unknown, unknown, unknown>[];
  /**
   * LIVE interceptor parent. The app passes `interceptorParent: this`
   * alongside the snapshot so a LATER `app.use()` / `app.guard()` / `app.hook()`
   * reaches this app-shared spine harness too. Forwarded to {@link BaseHarness}.
   */
  readonly interceptorParent?: BaseHarness;
}

export class LoopExecutorHarness extends BaseHarness<"loop"> implements LoopExecutorProtocol {
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly aborted = new Map<string, string | undefined>();

  /**
   * The `loop:run-execution` STREAMING command (`commandStream`). Its chunks ARE the {@link LoopExecutionEvent}s the run produces;
   * the body emits through the threaded sink. The session consumes the `.fx`
   * sink-fold face (in-fiber); the drain-only Promise facade
   * ({@link runExecution}) is the `.run` face (no-op sink). `exposure:
   * "internal"` — `RunExecutionInput` carries live refs.
   */
  private readonly runExecutionCmd: StreamCommand<
    RunExecutionInput,
    LoopExecutionEvent,
    ExecutionTerminal,
    LoopExecutorError | NoModelForExecutionError | ResponseValidationError
  >;

  constructor(
    scopeId: string,
    journal: OperationJournal,
    bus: EventBus,
    inbox: MessageInbox,
    options: LoopExecutorHarnessOptions = {},
  ) {
    super("loop", scopeId, journal, bus, inbox, {
      inheritedInterceptors: options.inheritedInterceptors,
      interceptorParent: options.interceptorParent,
    });

    // ADR 89 §3 — the per-tick round as a declared command. ONE tick
    // iteration THROUGH SETTLE (render → model → tool → apply → tick-end);
    // its terminal IS the tick barrier the run-execution loop awaits. The
    // DECIDE (continuation policy) stays OUT, in the run-execution
    // while-loop. Declared here (like `run-execution`) so it mints
    // `onBeforeLoopTick`/`onAfterLoopTick` and emits phases like every op;
    // reached via `this.commandEffect` inside `runExecutionBody` so it runs
    // IN the run-execution fiber (ADR 77 one-fiber — parentOpId auto-threads,
    // kill/resume interruption propagates). `exposure: "internal"`:
    // `TickInput` carries LIVE refs (compiler/executor/tool/applicator +
    // the session's resolvers), so the verb is NOT inbox/wire-addressable
    // (ADR 51 §1.2). Deterministic opId keyed by the tick's `tickId`. The
    // returned Promise facade is unused — the loop composes the twin.
    this.command<TickInput, TickResult, unknown>({
      name: "loop:tick",
      exposure: "internal",
      opId: (i) => `loop:tick:${i.tickId}`,
      scope: (i) => ({
        sessionId: i.sessionId,
        executionId: i.executionId,
        tickId: i.tickId,
        // SP5 — sub-agent attribution: every tick envelope carries the
        // session's spawn lineage when it is a spawned child.
        ...(i.spawnPath !== undefined ? { spawnPath: i.spawnPath } : {}),
        ...(i.connectionId !== undefined ? { connectionId: i.connectionId } : {}),
        ...(i.clientId !== undefined ? { clientId: i.clientId } : {}),
        ...(i.principal !== undefined ? { principal: i.principal } : {}),
        ...pick(i, ["actor"]),
      }),
      handler: (i) => this.tickBody(i),
    });

    // ADR 51 §2 + ADR 77 — the execution as a STREAMING command. Its chunks
    // ARE the `LoopExecutionEvent`s; `runExecutionBody` emits through the
    // threaded `sink` where it used to call `input.onEvent?.(...)`. One
    // channel — the sink IS the event stream (no parallel push-callback).
    // Registered like `loop:tick` (`exposure: "internal"` — `RunExecutionInput`
    // carries live refs, ADR 51 §1.2), reached via the three `commandStream`
    // faces: the session composes `.fx` (sink-fold, in-fiber), the Promise
    // facade drains `.run` (no-op sink). The op name `loop:command:run-execution`
    // + opId `loop:execution:<id>` + scope are preserved byte-identically, so
    // the boundary hooks (`onBefore/AfterLoopRunExecution`) fire exactly as
    // before; the `chunk` field additionally mints `onLoopRunExecutionChunk`.
    this.runExecutionCmd = this.commandStream<
      RunExecutionInput,
      LoopExecutionEvent,
      ExecutionTerminal,
      LoopExecutorError | NoModelForExecutionError | ResponseValidationError
    >({
      name: "loop:run-execution",
      exposure: "internal",
      opId: (i) => `loop:execution:${i.executionId}`,
      scope: (i) => ({
        sessionId: i.sessionId,
        executionId: i.executionId,
        // SP5 — every execution envelope from a spawned child carries its
        // spawn lineage so sub-agent work is attributable on the bus/journal.
        ...(i.spawnPath !== undefined ? { spawnPath: i.spawnPath } : {}),
        ...(i.connectionId !== undefined ? { connectionId: i.connectionId } : {}),
        ...(i.clientId !== undefined ? { clientId: i.clientId } : {}),
        ...(i.principal !== undefined ? { principal: i.principal } : {}),
        ...pick(i, ["actor"]),
      }),
      body: (i, sink) => this.runExecutionBody(i, sink),
    });
  }

  /**
   * Adds `<ns>.tick.index` (1-based) to the base identity ids on the
   * `loop:command:tick` span only — `run-execution` carries no tick index.
   * Input-derived and always-on (the identity seam).
   */
  protected override spanAttributes(
    op: Operation<unknown, unknown, unknown>,
  ): Readonly<Record<string, unknown>> {
    const base = super.spanAttributes(op);
    if (op.name !== "loop:command:tick") return base;
    const idx = (op.input as { tickIndex?: unknown } | undefined)?.tickIndex;
    return typeof idx === "number"
      ? { ...base, [`${this.telemetryNamespace}.tick.index`]: idx }
      : base;
  }

  // ──────── LoopExecutorProtocol ────────

  /**
   * The Effect-canonical `.fx` surface (the dual-typed edge). The
   * session harness reaches `loop.fx.runExecution(input, sink)` to compose an
   * execution into one fiber tree AND drain its events through
   * `sink`; the plain `loop.runExecution(...)` Promise below is the drain-only
   * facade (the `commandStream` `.run` face, no-op sink). Both drive the SAME
   * streaming command — `.fx` is the sink-fold twin, un-run.
   */
  get fx(): LoopExecutorFx {
    return {
      ...super.fx,
      runExecution: (input, sink) => this.runExecutionCmd.fx(input, sink),
    };
  }

  runExecution(input: RunExecutionInput): Promise<ExecutionTerminal> {
    return this.runExecutionCmd.run(input);
  }

  abort(input: { executionId: string; reason?: string }): Promise<void> {
    return runHarnessProtocol(
      Effect.sync(() => {
        const reason = input.reason ?? "aborted";
        this.aborted.set(input.executionId, reason);
        const entry = this.inFlight.get(input.executionId);
        if (entry) {
          entry.abortReason = reason;
          // Structured cancellation (Stage 5): fire the per-execution
          // controller so an IN-FLIGHT model call / tool handler tears
          // down now, not at the next tick-boundary check. Pre-run aborts
          // (no entry yet) still land via the `aborted` map's tick-top
          // check. Idempotent — a second abort on an already-aborted
          // controller is a no-op.
          entry.controller.abort(reason);
        }
      }),
    );
  }

  // ──────── inbox dispatch ────────

  protected handleMessage(
    _msg: MessageEnvelope,
  ): Effect.Effect<unknown, MessageHandlerError, never> {
    return Effect.fail(
      new HandlerError({ cause: new Error("loop executor inbox dispatch not yet wired") }),
    );
  }

  // ──────── internals ────────

  /**
   * The tick loop as ONE `Effect.gen` fiber. Every downstream
   * harness call composes in-fiber via its `.fx` twin — no `runPromise`
   * root between boundaries — the session's `notifyTickEnd` bridge callback
   * is Effect-canonical and composed directly (it carries no span).
   * The imperative control flow (while / break /
   * accumulate) is unchanged from the Promise original — the characterization
   * suite pins it byte-identical. Any uncaught twin failure folds to
   * `ExecutionError` at the boundary (the two locally-handled failures —
   * a streaming `.result` reject and a hard tool-dispatch throw — are caught
   * in-body via `Effect.either`, exactly as the Promise version try/caught
   * them). `inFlight`/`aborted` cleanup rides `Effect.ensuring`.
   *
   * Streaming-up: the body is the `commandStream` body, emitting
   * each {@link LoopExecutionEvent} through `sink` (in-fiber, in order) where
   * it used to call the retired `input.onEvent?.(...)`. The SAME `sink` is
   * threaded into each `loop:tick` via `TickInput.emit`, so the tick's own
   * events (`tick-start`, model deltas, tool-dispatch lifecycle) interleave in
   * emission order on the one channel.
   */
  private runExecutionBody(
    input: RunExecutionInput,
    sink: (event: LoopExecutionEvent) => Effect.Effect<void>,
  ): Effect.Effect<
    ExecutionTerminal,
    LoopExecutorError | NoModelForExecutionError | ResponseValidationError,
    never
  > {
    const executionId = input.executionId;
    return Effect.gen(this, function* () {
      // Structured cancellation (Stage 5) — a per-execution controller
      // `abort()` fires. Merge it with the caller's `input.signal` into
      // ONE `execSignal` threaded to every in-flight edge (executor model
      // call + tool dispatch), so a mid-flight `abort()` tears the work
      // down immediately. The tick-top checks below still catch the
      // pre-run / between-tick cases off the `aborted` map + `input.signal`.
      const controller = new AbortController();
      // Optional execution timeout (Stage 5) — fires the SAME structured
      // abort path (controller + aborted map) so in-flight model/tool work
      // tears down and the terminal lands `canceled` with `stopReason:
      // "timeout"`. No default — the field is opt-in. Cleared on every exit.
      let timedOut = false;
      const timeoutTimer =
        input.timeoutMs !== undefined
          ? setTimeout(() => {
              timedOut = true;
              this.aborted.set(executionId, "execution timeout");
              controller.abort("execution timeout");
            }, input.timeoutMs)
          : undefined;
      this.inFlight.set(executionId, {
        executionId,
        controller,
        ...(timeoutTimer !== undefined ? { timer: timeoutTimer } : {}),
      });
      if (this.aborted.has(executionId)) controller.abort(this.aborted.get(executionId));
      const execSignal = mergeAbortSignals(input.signal, controller.signal);

      const acc: TickAccumulator = {
        // Resume seed (execution-resume.md §3.4): a re-driven execution's ticks
        // continue past its last committed tick; maxTicks stays the execution's
        // TOTAL budget, so the resumed run gets the remainder.
        ticks: input.startTickIndex ?? 0,
        output: [],
        toolResults: [],
      };

      // Deterministic tick id per (executionId, tickIndex): a re-driven
      // tick keys its ops identically so `lookupTerminal` short-circuits
      // the ones that already completed — memoize-and-re-drive (ADR 109).
      const tickIdFor = (index: number): string => `tick-${executionId}-${index}`;

      // ADR 99 slice 2 — consecutive failed terminals, reset by any success.
      // Bounds the retry loop no matter what the decide fold asks for.
      let consecutiveFailures = 0;
      const maxConsecutiveFailedTicks =
        input.maxConsecutiveFailedTicks ?? DEFAULT_MAX_CONSECUTIVE_FAILED_TICKS;

      let stopReason: LoopStopReason = "end";

      // The account of a bad stop, kept alongside the stop reason it produced.
      // Without this the mapping below was one-way and lossy: the outcome became a
      // word (`executor_failed` / `vetoed`) and the evidence that explained it was
      // dropped at the statement that read it, so no consumer — caller, timeline,
      // UI, eval — could say why a turn ended the way it did. Serialized here (not
      // at the boundary) because every reader is across a wire.
      let stopCause: StopCause | undefined;

      // §B2 structured-output run-level state. `terminalCapture` is lifted from
      // the tick that called the terminal tool onto the ExecutionRunResult;
      // `terminalStrategy` (last observed) decides whether a MISS warrants the
      // forced wrap-up tick.
      let terminalCapture: { readonly toolName: string; readonly input: unknown } | undefined;
      let terminalStrategy: "tool" | "responseFormat" | undefined;
      let terminalToolName: string | undefined;
      // §B3 fix #3 — the RESOLVED output schema (send-level OR tree-resolved),
      // lifted from the tick. The loop validates the structured output against
      // it at result assembly (the loop is the validation authority).
      let outputSchema: import("@agentick/spec").StandardSchemaV1 | undefined;

      // Emit execution-start to the consumer (typed handle iterator).
      // The `useOnExecutionStart` lifecycle projection rides the
      // `loop:run-execution` command's own `onBeforeLoopRunExecution`
      // hook (ADR 89 §4) — the session's forwarder, not a loop feed.
      const executionStartedAt = Date.now();
      yield* sink({ kind: "execution-start", tick: 0 });

      // Default continuation policy: continue when the last tick
      // produced tool_use AND we have pending tool calls; stop
      // otherwise. Bounded by maxTicks. Subject to caller abort.
      while (acc.ticks < input.maxTicks) {
        // Cancellation check.
        if (this.aborted.has(executionId) || input.signal?.aborted) {
          stopReason = "aborted";
          break;
        }

        acc.ticks += 1;
        const tickIndex = acc.ticks;
        const tickId = tickIdFor(tickIndex);
        const tickStartedAt = Date.now();

        // Assemble the per-tick command input — the per-tick identity
        // (`tickId`/`tickIndex`, the hook's clean first fields) plus the LIVE
        // refs, the session resolvers, and the MERGED `execSignal`. In-process
        // only (`loop:tick` is `exposure: "internal"`); the refs never cross
        // the wire, so this is NOT a wire-serializable command input.
        const tickInput: TickInput = {
          tickId,
          tickIndex,
          maxTicks: input.maxTicks,
          executionId,
          sessionId: input.sessionId,
          mountId: input.mountId,
          ...(input.spawnPath !== undefined ? { spawnPath: input.spawnPath } : {}),
          ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
          ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
          ...(input.principal !== undefined ? { principal: input.principal } : {}),
          ...pick(input, ["actor"]),
          // Non-zero ⇒ the previous tick failed and was force-continued, so
          // this tick is its retry (ADR 99 slice 2).
          ...(consecutiveFailures > 0 ? { consecutiveFailures } : {}),
          compiler: input.compiler,
          modelExecutor: input.modelExecutor,
          target: input.target,
          toolExecutor: input.toolExecutor,
          stateApplicator: input.stateApplicator,
          signal: execSignal,
          resolveRenderContext: input.resolveRenderContext,
          resolveModelRef: input.resolveModelRef,
          resolveModel: input.resolveModel,
          stream: input.stream,
          ...(input.responseFormat !== undefined ? { responseFormat: input.responseFormat } : {}),
          ...(input.outputSpec !== undefined ? { outputSpec: input.outputSpec } : {}),
          ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
          // usage-cost.md §4.3 — the pricing seam rides INTO the tick,
          // because the stamp happens at tick settlement (the only point
          // where the settled usage and the resolved target coexist).
          ...(input.costResolver !== undefined ? { costResolver: input.costResolver } : {}),
          narrate: input.narrate,
          toolConcurrency: input.toolConcurrency,
          emit: sink,
        };

        // THE BARRIER (ADR 89 §3). Run the `loop:tick` command IN this fiber
        // and await its terminal. `commandEffect` composes the tick op in-fiber
        // (ADR 77 one-fiber: `parentOpId` auto-threads, kill/resume
        // interruption propagates), so the command terminal IS the tick barrier
        // the sequential `yield*` gave before. The command body runs the tick
        // THROUGH SETTLE (render → model → tool → apply → compiler tick-end);
        // `onBeforeLoopTick` fires on entry (over `TickInput`), `onAfterLoopTick`
        // on exit (over the settled `TickResult`). The DECIDE stays OUT (below).
        const tickResult = yield* this.commandEffect<TickInput, TickResult, unknown>(
          "loop:tick",
          tickInput,
        );

        // A canceled or vetoed terminal ends the run without reaching the
        // DECIDE (ADR 99 slice 2): an abort is not a failure to recover from,
        // and a veto is a policy decision that already happened.
        //
        // `vetoed` carries a guard's plain reason: a policy decision that
        // worked, not a break, which is why it does NOT become an error (see
        // `StopCause`). `canceled` needs neither; the stop reason already says
        // everything true about it.
        const executorTerminal = tickResult.executorTerminal;
        if (executorTerminal.outcome === "canceled" || executorTerminal.outcome === "vetoed") {
          stopReason = executorTerminal.outcome === "canceled" ? "aborted" : "vetoed";
          if (executorTerminal.outcome === "vetoed") {
            stopCause = {
              kind: "vetoed",
              ...omitUndefined({ reason: executorTerminal.reason }),
            };
          }
          break;
        }

        // A FAILED terminal reaches the DECIDE (ADR 99 slice 2). Nothing was
        // persisted — `applyExecutorResult` / `applyToolResults` run only on the
        // success path — so the timeline is exactly as the tick found it and a
        // `continue` here re-renders the same tree into an identical model
        // request, as a NEW tick with a fresh `tickId`.
        //
        // The fold's default is INVERTED for this outcome: abstain resolves to
        // stop, so absent any policy the run ends with today's `executor_failed`
        // + `stopCause`, byte-identical. Retry happens only when a participant
        // force-continues, and only while both hard caps have room — a cap stop
        // reports the LAST failure.
        if (executorTerminal.outcome === "failed") {
          consecutiveFailures += 1;
          const failForward = input.notifyTickEnd
            ? yield* withContext(
                { tickId },
                input.notifyTickEnd({
                  sessionId: input.sessionId,
                  executionId,
                  tickId,
                  outcome: "failed",
                  result: tickResult,
                }),
              )
            : undefined;
          const retry =
            failForward?.kind === "continue" &&
            consecutiveFailures < maxConsecutiveFailedTicks &&
            acc.ticks < input.maxTicks;
          if (retry) continue;
          stopReason = "executor_failed";
          stopCause = { kind: "failed", error: executorTerminal.error.toJSON() };
          break;
        }
        consecutiveFailures = 0;

        // Accumulate this tick's contribution from the settled `TickResult`
        // (the tick command body no longer mutates the run's accumulator).
        const result = executorTerminal.result;
        // usage-cost.md §7 — fold this tick into the run rollup: flat
        // totals, the per-model partition, and cost. The tick's `cost` was
        // stamped ONCE inside the tick body against the RESOLVED target
        // (§5); it is folded here and NEVER recomputed, which is the whole
        // reason a price published tomorrow cannot reprice this run.
        //
        // The fold runs for EVERY tick that reported usage, priced or not.
        // Skipping the unpriced ones is exactly how an unpriced tick
        // becomes invisible: `foldCost` degrades the total to `partial`
        // and counts the tick in `unpricedTicks`, so the run reports a
        // lower bound instead of a confident, silently-low `complete`
        // (§6 — the honesty rule). A tick that reported NO usage is not
        // unpriced, it is unmeasured — there is nothing to price and
        // nothing to attribute, so it does not enter the fold at all.
        if (result.usage !== undefined) {
          acc.rollup = foldUsageRollup(acc.rollup, tickResult.model, result.usage, tickResult.cost);
        }
        acc.output.push(...result.output);
        acc.toolResults.push(...tickResult.toolResults);
        acc.lastStopReason = result.stopReason;

        // §B2 — record the resolved strategy + any terminal capture from this
        // tick. Capture forces a STEER-PROOF stop below (a queued steer's
        // `continue` cannot override a delivered structured answer).
        if (tickResult.terminalStrategy !== undefined) {
          terminalStrategy = tickResult.terminalStrategy;
        }
        if (tickResult.terminalToolName !== undefined) {
          terminalToolName = tickResult.terminalToolName;
        }
        if (tickResult.terminalCapture !== undefined) {
          terminalCapture = tickResult.terminalCapture;
        }
        if (tickResult.resolvedOutputSchema !== undefined) {
          outputSchema = tickResult.resolvedOutputSchema;
        }
        const terminalCaptured = terminalCapture !== undefined;

        // `provisionalContinue` is the loop's INTRINSIC disposition (tool_use
        // with pending calls → keep ticking), computed inside the tick body and
        // surfaced as `tickResult.shouldContinue`; the DECIDE reads it below.
        const provisionalContinue = tickResult.shouldContinue;

        // ADR 67 §"flip the tick-end order" — THEN DECIDE. The session
        // folds its continuation predicates (gates + steering + tree stop)
        // into ONE `TickEndForwardDecision`, reading the settled
        // `TickResult`. The loop's combination below is UNCHANGED — it
        // already implements the two-tier resolution (stop-force >
        // continue-force > abstain), with `maxTicks` as the tier-1 hard cap.
        // `notifyTickEnd` is a session-provided callback (no span), composed
        // DIRECTLY in this fiber — it writes underneath (the steer drain
        // appends to the timeline; a gate transition sets its backing knob),
        // and those writes must be attributable to the tick that caused them.
        //
        // Composing in-fiber is necessary but NOT sufficient. `tickId` enters
        // the ambient `RuntimeContext` inside the `loop:command:tick` op and
        // unwinds when that op settles — and the DECIDE deliberately runs
        // AFTER it (ADR 89 §4: settle is IN the cascade, decide is OUT). So the
        // fiber is intact here and `executionId` flows, but `tickId` is already
        // gone. Measured: `knobs:command:set` from a gate transition landed
        // with `executionId` and no `tickId`, on all three phases.
        //
        // `withContext` re-annotates the ambient scope for the DECIDE's span.
        // This is an ATTRIBUTION dimension, not a parenthood claim — the tick
        // op has terminated and is not reopened; these ops simply record which
        // tick they are the consequence of, which is what makes "everything
        // tick N did" answerable at all.
        const forward = input.notifyTickEnd
          ? yield* withContext(
              { tickId },
              input.notifyTickEnd({
                sessionId: input.sessionId,
                executionId,
                tickId,
                outcome: "succeeded",
                result: tickResult,
              }),
            )
          : undefined;
        // §B2 steer-proof stop: a delivered structured answer terminates the
        // execution regardless of steering — `terminalCaptured` short-circuits
        // the fold so a forward `continue` cannot reopen the turn.
        const wantsContinue = terminalCaptured
          ? false
          : forward?.kind === "stop"
            ? false
            : provisionalContinue || forward?.kind === "continue";
        const halt =
          !terminalCaptured && forward?.kind === "stop" ? (forward.reason ?? "stop") : undefined;
        const tickStopReason: string = !wantsContinue
          ? halt !== undefined
            ? "halted"
            : result.stopReason
          : acc.ticks >= input.maxTicks
            ? "max_ticks"
            : "continue";
        const tickDuration = Date.now() - tickStartedAt;
        const shouldContinue = wantsContinue && acc.ticks < input.maxTicks;
        // Live observation of the stamp (usage-cost.md §7, tick level).
        // `cost` absent on a tick that reported usage means UNPRICED — a
        // renderer must say "unpriced", never "$0.00".
        const stamp = omitUndefined({ cost: tickResult.cost, model: tickResult.model });
        yield* sink({
          kind: "tick-end",
          tick: tickIndex,
          tickIndex,
          shouldContinue,
          stopReason: tickStopReason,
          usage: result.usage,
          ...stamp,
        });
        yield* sink({
          kind: "tick",
          tick: tickIndex,
          tickIndex,
          stopReason: tickStopReason,
          usage: result.usage ?? zeroUsage(),
          durationMs: tickDuration,
          ...stamp,
        });

        if (!wantsContinue) {
          // §B2 — a delivered structured output reports `output_delivered`, not
          // the provider's `tool_use`: the loop stopped on the delivery.
          if (terminalCaptured) {
            stopReason = "output_delivered";
          } else if (halt !== undefined) {
            stopReason = "halted";
            stopCause = { kind: "halted", reason: halt };
          } else {
            stopReason = result.stopReason;
          }
          break;
        }

        // Loop continues. If we'd exceed maxTicks on next iteration,
        // emit the canonical max_ticks stop.
        if (acc.ticks >= input.maxTicks) {
          stopReason = "max_ticks";
          break;
        }
      }

      // If we exited the loop because of maxTicks reached at the top
      // of the next iteration (uncommon — the break inside catches
      // most cases), normalize the stop reason.
      if (acc.ticks >= input.maxTicks && acc.lastStopReason === "tool_use") {
        stopReason = "max_ticks";
      }

      // Stage 5 — a timeout fired the structured abort; label the stop
      // precisely. `wasAborted` (below) reads the map the timer set, so the
      // terminal is `canceled` with reason "execution timeout".
      if (timedOut) {
        stopReason = "timeout";
      }

      // §B2 enforcement rung — the forced wrap-up tick. A required terminal
      // tool (tool strategy) that went uncalled while the model finished
      // NATURALLY (not aborted / vetoed / executor-failed / timed out) gets ONE
      // more tick with `toolChoice: { tool: <terminal> }` — a HARD provider
      // guarantee that the model calls it, args provider-constrained to the
      // schema. At the maxTicks cap there is no room: skip the wrap-up and
      // reject. Still no call after the wrap-up (the provider guarantee should
      // prevent this) → the same typed miss error.
      if (
        terminalStrategy === "tool" &&
        terminalCapture === undefined &&
        terminalToolName !== undefined &&
        !this.aborted.has(executionId) &&
        !timedOut &&
        stopReason !== "executor_failed" &&
        stopReason !== "vetoed" &&
        stopReason !== "aborted" &&
        stopReason !== "timeout"
      ) {
        if (acc.ticks >= input.maxTicks) {
          return yield* Effect.fail(
            new StructuredOutputIncomplete({ toolName: terminalToolName, reason: "max_ticks" }),
          );
        }
        acc.ticks += 1;
        const wrapTickId = tickIdFor(acc.ticks);
        const wrapInput: TickInput = {
          tickId: wrapTickId,
          tickIndex: acc.ticks,
          maxTicks: input.maxTicks,
          executionId,
          sessionId: input.sessionId,
          mountId: input.mountId,
          ...(input.spawnPath !== undefined ? { spawnPath: input.spawnPath } : {}),
          ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
          ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
          ...(input.principal !== undefined ? { principal: input.principal } : {}),
          ...pick(input, ["actor"]),
          compiler: input.compiler,
          modelExecutor: input.modelExecutor,
          target: input.target,
          toolExecutor: input.toolExecutor,
          stateApplicator: input.stateApplicator,
          signal: execSignal,
          resolveRenderContext: input.resolveRenderContext,
          resolveModelRef: input.resolveModelRef,
          resolveModel: input.resolveModel,
          stream: input.stream,
          ...(input.responseFormat !== undefined ? { responseFormat: input.responseFormat } : {}),
          ...(input.outputSpec !== undefined ? { outputSpec: input.outputSpec } : {}),
          ...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
          ...(input.costResolver !== undefined ? { costResolver: input.costResolver } : {}),
          toolChoice: { tool: terminalToolName },
          narrate: input.narrate,
          toolConcurrency: input.toolConcurrency,
          emit: sink,
        };
        const wrapResult = yield* this.commandEffect<TickInput, TickResult, unknown>(
          "loop:tick",
          wrapInput,
        );
        if (wrapResult.executorTerminal.outcome === "succeeded") {
          const wr = wrapResult.executorTerminal.result;
          // The forced wrap-up is a real tick against a real model — it
          // burns tokens and it costs money, so it folds like any other.
          if (wr.usage !== undefined) {
            acc.rollup = foldUsageRollup(acc.rollup, wrapResult.model, wr.usage, wrapResult.cost);
          }
          acc.output.push(...wr.output);
          acc.toolResults.push(...wrapResult.toolResults);
          if (wrapResult.resolvedOutputSchema !== undefined) {
            outputSchema = wrapResult.resolvedOutputSchema;
          }
          if (wrapResult.terminalCapture !== undefined) {
            terminalCapture = wrapResult.terminalCapture;
            // §B2 — the forced wrap-up delivered the output.
            stopReason = "output_delivered";
          }
        }
        if (terminalCapture === undefined) {
          return yield* Effect.fail(
            new StructuredOutputIncomplete({
              toolName: terminalToolName,
              reason: "no_terminal_call",
            }),
          );
        }
      }

      // §B3 fix #3 — the LOOP is the structured-output validation authority.
      // The resolved schema (send-level `input.outputSpec` OR the tree-resolved
      // `<Output>`, lifted from the ticks) is always in loop scope, so validate
      // HERE — this closes the former tree-data gap: a tree-only `<Output>` now
      // produces a validated `data`, not just an enforced completion. A bare
      // `responseFormat` send WITHOUT `output`/tree-`<Output>` lifted no schema
      // and so keeps its no-validation behavior.
      const capture: StructuredOutputCapture | undefined =
        terminalCapture !== undefined
          ? { strategy: "tool", input: terminalCapture.input }
          : terminalStrategy === "responseFormat"
            ? {
                strategy: "responseFormat",
                text: acc.output
                  .filter((b): b is { type: "text"; text: string } => b.type === "text")
                  .map((b) => b.text)
                  .join(""),
              }
            : undefined;
      let data: { readonly value: unknown } | undefined;
      if (outputSchema !== undefined && capture !== undefined) {
        const validated = yield* Effect.promise(() =>
          validateStructuredOutput(outputSchema!, capture),
        );
        if ("error" in validated) return yield* Effect.fail(validated.error);
        data = { value: validated.value };
      }

      const runResult: ExecutionRunResult = {
        executionId,
        ticks: acc.ticks,
        // The flat total — safe to sum, meaningless to price. A run can
        // change model mid-flight, so this bag routinely mixes rate tiers;
        // `byModel` below is what makes cost computable (usage-cost.md §7).
        usage: acc.rollup?.usage ?? zeroUsage(),
        ...(acc.rollup !== undefined ? { byModel: acc.rollup.byModel } : {}),
        // Absent when the run recorded no usage at all — an absent cost and
        // a zero cost are different claims (§6).
        ...(acc.rollup?.cost !== undefined ? { cost: acc.rollup.cost } : {}),
        stopReason,
        output: acc.output,
        toolResults: acc.toolResults,
        // §B3 — the VALIDATED structured output (both strategies). The session
        // lifts it verbatim onto `SendResult.data`.
        ...(data !== undefined ? { data: data.value } : {}),
        // §B2 — the raw terminal capture (tool strategy), kept for
        // observability alongside the validated `data`.
        ...(terminalCapture !== undefined ? { terminalCapture } : {}),
        // WHY it stopped badly. The session lifts this onto `SendResult.stopCause`
        // AND onto the turn-boundary record — the caller's channel and the durable
        // one.
        ...(stopCause !== undefined ? { stopCause } : {}),
      };

      // The cancellation discriminant. BOTH entry points land `canceled`: an
      // `abort()` / timeout (which populates the `aborted` map) AND a
      // caller-supplied `input.signal` abort or an executor-internal cancel
      // (which never touch the map, and are observable only through the
      // abort-derived `stopReason`). The cancellation SOURCE is not part of the
      // terminal contract — only the fact of cancellation is. `stopReason` is
      // never "aborted" on a path that isn't an abort, so this cannot
      // false-positive a natural completion.
      const wasAborted = this.aborted.has(executionId) || stopReason === "aborted";
      const abortReason = this.aborted.get(executionId);
      const terminal: ExecutionTerminal = wasAborted
        ? {
            outcome: "canceled",
            ...(abortReason !== undefined ? { reason: abortReason } : {}),
            result: runResult,
          }
        : { outcome: "succeeded", result: runResult };

      // Emit execution-end. The `useOnExecutionEnd` projection rides
      // `onAfterLoopRunExecution` (ADR 89 §4) — the session's forwarder, not a
      // loop feed.
      yield* sink({
        kind: "execution-end",
        tick: acc.ticks,
        stopReason,
        ...(wasAborted ? { aborted: true } : {}),
      });
      // Run-level SUMMARY — the execution twin of the per-tick `kind: "tick"`
      // event, after the boundary event exactly as `"tick"` follows
      // `"tick-end"`. Every terminal reaching this point carries a result
      // (the failure path exits through `catchAll` below and emits no
      // summary, as a failed tick emits no `"tick"`).
      yield* sink({
        kind: "execution",
        tick: acc.ticks,
        output: runResult.output,
        stopReason,
        usage: runResult.usage,
        durationMs: Date.now() - executionStartedAt,
      });

      return terminal;
    }).pipe(
      // Any uncaught twin failure (renderTree / project / normalize / run /
      // replaceCompilerTools / apply* / a bridge reject) folds to
      // `ExecutionError` — the boundary the Promise original hit when an
      // un-try/caught `await` threw. The two locally-handled failures
      // (streaming `.result`, hard tool throw) are already absorbed in-body.
      Effect.catchAll(
        (
          cause,
        ): Effect.Effect<
          never,
          LoopExecutorError | NoModelForExecutionError | ResponseValidationError
        > =>
          // `NoModelForExecutionError` (raised at the per-tick model resolution),
          // an already-`ExecutionError` cause, AND the §B2/§B3 structured-output
          // errors (collision / miss / multi-output / validation — the session
          // rejects the send with the typed error) surface UNWRAPPED; every
          // other uncaught twin failure folds to `ExecutionError`.
          Effect.fail(
            cause instanceof ExecutionError ||
              cause instanceof NoModelForExecutionError ||
              cause instanceof DeclaredModelUnresolvedError ||
              cause instanceof ModelRealizerMissingError ||
              cause instanceof TerminalToolNameCollision ||
              cause instanceof StructuredOutputIncomplete ||
              cause instanceof MultipleStructuredOutputs ||
              cause instanceof ResponseValidationError
              ? cause
              : new ExecutionError({ cause }),
          ),
      ),
      // inFlight/aborted cleanup on every exit (success, failure, interrupt)
      // — the Promise original's `finally`. Also clears the timeout timer
      // (Stage 5) so it can't fire after the execution settled.
      Effect.ensuring(
        Effect.sync(() => {
          const entry = this.inFlight.get(executionId);
          if (entry?.timer !== undefined) clearTimeout(entry.timer);
          this.inFlight.delete(executionId);
          this.aborted.delete(executionId);
        }),
      ),
    );
  }

  /**
   * The `loop:tick` command body — ONE tick iteration:
   * render → per-tick model resolve → execute (stream | run) → tool
   * dispatch → state apply → build `TickResult`. Returns the
   * {@link TickResult}; the run-execution continuation accumulates from it
   * and runs the DECIDE (continuation policy stays OUT of this
   * command — settle is IN, decide is OUT). The tick-end SETTLE (tree
   * settle + `useOnTickEnd` effects) is NOT a loop concern anymore:
   * the session registers it as an in-cascade
   * `onAfterLoopTick` hook, which runs over the returned `TickResult`
   * BEFORE the command terminal resolves — so the barrier the old inline
   * settle provided is preserved by the hook cascade. On a model-executor
   * failure the body returns EARLY with a failed `executorTerminal` — the
   * continuation maps the outcome to a stop reason and breaks (the
   * session's forwarder skips the settle for non-succeeded terminals).
   *
   * Reached via `commandEffect` from {@link runExecutionBody}, so it stays in
   * the run-execution fiber (one-fiber) — `input.signal` (the merged
   * `execSignal`) interruption + `parentOpId` threading are preserved, and the
   * command terminal IS the tick barrier. Any uncaught twin failure rides the
   * command's `E` channel to the run-execution boundary's `Effect.catchAll`
   * (→ `ExecutionError`), as before.
   */
  private tickBody(input: TickInput): Effect.Effect<TickResult, unknown, never> {
    const { executionId, tickId, tickIndex } = input;
    const execSignal = input.signal;
    // The model executor is APP-level — it has no construction-bound principal
    // to stamp, so the scope it emits its deltas under has to arrive carrying
    // the session's (ADR 48).
    const modelScope = omitUndefined({
      sessionId: input.sessionId,
      executionId,
      tickId,
      principal: input.principal,
      actor: input.actor,
    });
    const inFlight = this.inFlight;
    const logRenderDiagnostics = (diagnostics: readonly ReconcileDiagnostic[]) => {
      for (const d of diagnostics) {
        void Effect.runFork(
          this.emitLog(modelScope, d.severity === "info" ? "debug" : d.severity, d, "compiler"),
        );
      }
    };
    return Effect.gen(function* () {
      // Tick-start orchestration event (public stream). The
      // `useOnTickStart` projection rides `onBeforeLoopTick` (ADR 89 §4).
      // A non-zero preceding-failure count means this tick re-issues the last
      // one (ADR 99 slice 2) — the counter only survives a force-continue.
      const precedingFailures = input.consecutiveFailures ?? 0;
      yield* input.emit({
        kind: "tick-start",
        tick: tickIndex,
        tickIndex,
        ...(precedingFailures > 0 ? { retryOfTick: tickIndex - 1 } : {}),
      });

      // 1. Render. The catalog a render sees is whatever the registry holds
      // BEFORE the tree's own `<tool>` declarations land, so a tree that
      // renders its catalog is one pass stale: render, sync, and re-render
      // once when the model-exposed set changed.
      const listModelTools = (): readonly ToolInfo[] =>
        input.toolExecutor.tools.list({ exposure: "model" });
      const toolGroups = input.toolExecutor.groups?.list() ?? [];
      const renderWith = (model: RegisteredModel | undefined, tools: readonly ToolInfo[]) =>
        input.compiler.fx.renderTree({
          mountId: input.mountId,
          sessionId: input.sessionId,
          executionId,
          renderContext: {
            ...input.resolveRenderContext?.(model),
            tick: { index: tickIndex, max: input.maxTicks },
            tools,
            ...(toolGroups.length > 0 ? { toolGroups } : {}),
          },
        });
      const compilerBinding = { scope: "compiler", mountId: input.mountId } as const;
      const syncCompilerTools = (tree: RenderedTree) =>
        input.toolExecutor.fx.replaceCompilerTools({
          mountId: input.mountId,
          registrations: (tree.declarations?.tools ?? []).map((d) =>
            toRegistration(d, compilerBinding),
          ),
        });
      const renderSynced = (model: RegisteredModel | undefined) =>
        Effect.gen(function* () {
          const toolsSeenByRender = listModelTools();
          let rendered = yield* renderWith(model, toolsSeenByRender);
          yield* syncCompilerTools(rendered.tree);
          const toolsAfterSync = listModelTools();
          if (!sameToolNames(toolsSeenByRender, toolsAfterSync)) {
            rendered = yield* renderWith(model, toolsAfterSync);
            yield* syncCompilerTools(rendered.tree);
          }
          return rendered;
        });
      const treeModel = (tree: RenderedTree) =>
        Effect.suspend(() => {
          const ref = tree.declarations?.model?.modelRef;
          if (ref === undefined) return Effect.succeed(undefined);
          const model = input.resolveModelRef?.(ref);
          return model === undefined
            ? Effect.fail(new DeclaredModelUnresolvedError({ modelRef: ref }))
            : Effect.succeed(model);
        });

      // 2. Resolve the step's model (`model:resolve`). The resolved model is
      // the only model anything after this point sees: when it differs from
      // the one the render assumed, re-render once with it active. The answer
      // is final; a tree that declares something else again is reported.
      const assumed = inFlight.get(executionId)?.model ?? registeredOf(input);
      let renderResult = yield* renderSynced(assumed);
      const declared = yield* treeModel(renderResult.tree);
      const stepModel: RegisteredModel = input.resolveModel
        ? yield* input.resolveModel(declared, { executionId, tickId })
        : (declared ?? registeredOf(input) ?? (yield* Effect.fail(new NoModelForExecutionError())));
      if (!sameModel(stepModel, assumed)) {
        const settled = yield* renderSynced(stepModel);
        const redeclared = yield* treeModel(settled.tree);
        if (!sameModel(redeclared, declared)) {
          renderResult = {
            ...settled,
            diagnostics: [...settled.diagnostics, unstableModelDiagnostic],
          };
        } else {
          renderResult = settled;
        }
      }
      const stepEntry = inFlight.get(executionId);
      if (stepEntry !== undefined) stepEntry.model = stepModel;
      // TODO(render-diagnostics-dedup): logged every tick; dedupe per code+path per session.
      logRenderDiagnostics(renderResult.diagnostics);
      const tickModelExecutor = stepModel.modelExecutor;
      const tickTarget = stepModel.target;
      // 2. Layered-tools compile (#138).
      //
      // The compiler emitted tool declarations in `renderResult.tree
      // .declarations.tools` (the IR's record of THIS render's
      // contribution). Sync that into the tool executor's registry
      // as the compiler-bound slice, then ask the registry for the
      // precedence-resolved model-visible set — the unification of
      // every layered seam (gateway/app/session/execution/extension/
      // compiler). The projection reads that set, not the IR slot.
      // Both compose in-fiber via `.fx`. Done BEFORE the config overlay
      // because the structured-output strategy resolution (§B2) reads
      // `modelTools.length` to resolve `"auto"`.
      const compiledModelTools = yield* input.toolExecutor.fx.compileForTick({
        exposure: "model",
      });

      // C2 — per-execution tool RESTRICTION (three-audiences-plan §C split).
      // Filter the MERGED, precedence-resolved model-visible list down to the
      // allowlisted canonical names. Applied HERE — after the merge, BEFORE
      // structured-output terminal-tool injection below — so the loop-owned
      // terminal tool is never filtered, and `resolveAutoStrategy` (which reads
      // `modelTools.length`) sees the POST-restriction count (an empty result
      // ⇒ `toolsMounted: false`). Set membership on canonical `name` only;
      // aliases + dispatch-door tools are unaffected (this scopes the model's
      // view, not the registry). Absent allowlist ⇒ pass-through.
      const modelTools: readonly ToolDeclaration[] =
        input.allowedTools !== undefined
          ? (() => {
              const allow = new Set(input.allowedTools);
              return compiledModelTools.filter((t) => allow.has(t.name));
            })()
          : compiledModelTools;

      // Structured-output resolution (three-audiences-plan §B2). Merge the
      // effective spec (send-level `input.outputSpec` wins over the tree-level
      // `<Output>` declaration), resolve `"auto"` against the model-visible
      // tool count, and — for the `"tool"` strategy — APPEND the synthetic
      // terminal tool at the TAIL of `modelTools` (the registry already
      // tail-sorts execution bindings). The tail is NOT cache-stable: a
      // provider keys on the whole tool list, so a structured tick re-bills
      // its context (measured on Gemini — see `reflectionRequest`). A
      // collision with a model-exposed tool of the same name fails loud rather
      // than shadowing. The `"responseFormat"` strategy synthesizes a
      // json_schema directive folded into the config overlay below.
      const treeOutputs = renderResult.tree.declarations?.outputs ?? [];
      if (input.outputSpec === undefined && treeOutputs.length > 1) {
        return yield* Effect.fail(new MultipleStructuredOutputs({ count: treeOutputs.length }));
      }
      const outputSpec = input.outputSpec ?? outputSpecFromTree(treeOutputs);
      let terminalStrategy: "tool" | "responseFormat" | undefined;
      let modelToolsForRun: readonly ToolDeclaration[] = modelTools;
      let structuredResponseFormat: SpecConfig["responseFormat"] | undefined;
      if (outputSpec !== undefined) {
        terminalStrategy =
          outputSpec.strategy === "tool" || outputSpec.strategy === "responseFormat"
            ? outputSpec.strategy
            : resolveAutoStrategy(modelTools.length, tickTarget.capabilities);
        if (terminalStrategy === "tool") {
          if (modelTools.some((t) => t.name === outputSpec.toolName)) {
            return yield* Effect.fail(
              new TerminalToolNameCollision({ toolName: outputSpec.toolName }),
            );
          }
          modelToolsForRun = [...modelTools, terminalToolDeclaration(outputSpec)];
        } else {
          structuredResponseFormat = responseFormatDirective(outputSpec);
        }
      }
      // Tool rung (backlog F): `internal` is a property of the DECLARATION. It
      // is stamped on the model's own tool-call deltas here, before dispatch,
      // so a client skips the call from its first event rather than rendering
      // a pending row it then has to take back.
      const isInternalTool = (name: string): boolean =>
        modelToolsForRun.find((t) => t.name === name)?.annotations?.internal === true;
      const stampInternal = (delta: AdapterDelta): AdapterDelta => {
        if (
          (delta.type === "tool-call-start" || delta.type === "tool-call") &&
          isInternalTool(delta.name)
        ) {
          return { ...delta, internal: true };
        }
        if (
          delta.type === "content" &&
          delta.content.type === "tool_use" &&
          isInternalTool(delta.content.name)
        ) {
          return {
            ...delta,
            content: { ...delta.content, metadata: { ...delta.content.metadata, internal: true } },
          };
        }
        return delta;
      };

      // Per-tick config overlay, folded OVER the render's `config`:
      //   1. `input.responseFormat` — the SEND-level declarative directive
      //      (trail-response-format-send) OR (2) the `responseFormat`-strategy
      //      directive synthesized from `input.outputSpec` above. Spread LAST
      //      so an explicit send-level directive wins over tree config.
      //   3. `input.toolChoice` — the forced wrap-up tick's `{ tool }` (§B2).
      const configOverlay: Partial<SpecConfig> = {
        ...(input.responseFormat !== undefined ? { responseFormat: input.responseFormat } : {}),
        ...(structuredResponseFormat !== undefined
          ? { responseFormat: structuredResponseFormat }
          : {}),
        ...(input.toolChoice !== undefined ? { toolChoice: input.toolChoice } : {}),
      };
      const tickCompiled =
        Object.keys(configOverlay).length > 0
          ? {
              ...renderResult.tree,
              config: {
                ...renderResult.tree.config,
                ...configOverlay,
              } as SpecConfig,
            }
          : renderResult.tree;

      // 2b. Provider-EXECUTED tools (Pass D). Unlike `modelTools`, these
      //     bypass the tool executor entirely — no `replaceCompilerTools`,
      //     no `compileForTick`, no precedence fold. The data is already in
      //     the IR: the compiler collected any tree-declared provider
      //     tools into `declarations.providerTools`, so we thread that slice
      //     straight to the executor's `project` phase. The projection
      //     (`buildProviderTools`) dedupes by provider+name, last-wins.
      //     TODO(pass-d): thread config-level provider tools
      //     (createApp/createSession `{ providerTools }`) once that config
      //     seam exists — this run threads ONLY the compiled-tree source, so
      //     a provider tool contributes iff a rendered tree declares it.
      const providerTools = tickCompiled.declarations?.providerTools ?? [];

      // 3. Execute. Streaming is the DEFAULT path — it is what every real
      //    provider call takes, what the session already resolves to
      //    (`SendInput.stream ?? defaultStreaming ?? capabilityDefault`), and
      //    the only path that emits deltas for chunk hooks to observe. Omitting
      //    `stream` used to mean "don't stream", which made the cheap-to-write
      //    test harness silently exercise a path no deployment takes. Opt OUT
      //    with an explicit `stream: false`.
      //
      //    Still gated on capability: `executeStream` must exist AND the target
      //    must not explicitly disable streaming.
      const wantsStreaming =
        (input.stream ?? true) &&
        typeof tickModelExecutor.executeStream === "function" &&
        (tickTarget.capabilities?.supportsStreaming ?? true);

      let executorTerminal: ExecutorTerminal<LanguageModelExecutionResult>;

      if (wantsStreaming) {
        // Streaming path — project → executeStream(sink) → normalize,
        // all in ONE fiber (the sink-fold twin; no queue). The sink
        // forwards each AdapterDelta (including the symmetric summary
        // events) as a `model` event — NO loop-side synthesis on this
        // path (adapter already owns symmetric event emission).
        // All three phases fold to a failed terminal, not a rejected run: a
        // rejection exits through the run's `catchAll` as an `ExecutionError`,
        // which reaches the boundary record with no cause and the decide fold
        // never (ADR 99). The Promise version caught exactly the `.result`
        // rejection here (#182 Option A); project and normalize threw past it.
        const projectedOrFailure = yield* Effect.either(
          tickModelExecutor.fx.project({
            compiled: tickCompiled,
            target: tickTarget,
            scope: modelScope,
            tools: modelToolsForRun,
            ...(providerTools.length > 0 ? { providerTools } : {}),
            ...(input.narrate !== undefined ? { narrate: input.narrate } : {}),
          }),
        );
        if (Either.isLeft(projectedOrFailure)) {
          return failedTickResult(input, streamTerminal(projectedOrFailure.left));
        }
        const projected = projectedOrFailure.right;
        const blockTimes = new StreamedBlockTimes();
        const streamed = yield* Effect.either(
          tickModelExecutor.fx.executeStream(
            {
              targetInput: projected,
              target: tickTarget,
              scope: modelScope,
              signal: execSignal,
            },
            (delta) => {
              blockTimes.observe(delta);
              return input.emit({ kind: "model", tick: tickIndex, delta: stampInternal(delta) });
            },
          ),
        );
        if (Either.isLeft(streamed)) {
          // Non-success terminal — returned WITHOUT settling. The continuation
          // maps the outcome to its stop reason and breaks (the pre-command
          // inline `break` before the tick-end bridge).
          return failedTickResult(input, streamTerminal(streamed.left));
        }
        const normalizedOrFailure = yield* Effect.either(
          tickModelExecutor.fx.normalize({
            targetOutput: streamed.right,
            target: tickTarget,
            scope: modelScope,
          }),
        );
        if (Either.isLeft(normalizedOrFailure)) {
          return failedTickResult(input, streamTerminal(normalizedOrFailure.left));
        }
        const normalized = normalizedOrFailure.right;
        // The non-streaming `run` stamps this inside the executor, where one
        // call sees both halves. Here the loop composes the three phases
        // itself, so `normalize` never meets the input that was sent and the
        // stamp has to happen at the only point holding both.
        executorTerminal = {
          outcome: "succeeded",
          result: {
            ...normalized,
            output: blockTimes.stamp(normalized.output),
            ...(tickModelExecutor.estimateInput
              ? { estimate: tickModelExecutor.estimateInput(projected, tickTarget) }
              : {}),
          },
        };
      } else {
        // Non-streaming path: classic project → execute → normalize via run.
        executorTerminal = yield* tickModelExecutor.fx.run({
          compiled: tickCompiled,
          target: tickTarget,
          scope: modelScope,
          tools: modelToolsForRun,
          signal: execSignal,
          ...(providerTools.length > 0 ? { providerTools } : {}),
          ...(input.narrate !== undefined ? { narrate: input.narrate } : {}),
        });
      }

      if (executorTerminal.outcome !== "succeeded") {
        // Non-success terminal (canceled/vetoed/failed) — no settle; the
        // continuation maps the outcome to the stop reason and breaks.
        return failedTickResult(input, executorTerminal);
      }

      const result = executorTerminal.result;

      // ── usage-cost.md §5 — the tick's cost, settled once ────────────
      //
      // The model executor stamps `result.cost` and `result.model` against
      // the model that SERVED, which it alone knows when a fallback answered.
      // The loop adds the one thing the executor has no view of: the app's
      // resolver, which wins whenever it answers. An executor that stamps
      // nothing is priced from the target's declared `rates`, and with none
      // the tick is unpriced — a recorded fact, not a zero (§6).
      //
      // The tick carries a number and a `rateRef`, not a recipe, so a price
      // published tomorrow cannot reach it. `resolveTickCost` holds the
      // order; the loop does no arithmetic of its own.
      const servedTarget: ExecutionTarget =
        result.model !== undefined ? { ...tickTarget, ...result.model } : tickTarget;
      const tickCost =
        result.usage !== undefined
          ? resolveTickCost(
              {
                target: servedTarget,
                usage: result.usage,
                sessionId: input.sessionId,
                executionId,
                tickId,
              },
              input.costResolver,
              result.cost,
            )
          : undefined;
      // WHICH model produced it. Threaded out on the `TickResult` rather
      // than re-derived by the run loop — re-deriving would mean re-running
      // the `<Model>` cascade against a render that has since moved on, and
      // a `byModel` key that disagrees with what actually ran is worse than
      // none. Narrowed to the two identity fields on purpose: the full
      // target carries `rates`, and this rides wire-projected events.
      //
      // A target naming NEITHER stamps nothing rather than `{}` — spec's
      // `modelKey` reads both as `"unknown"`, so the only difference is a
      // meaningless empty object on every event.
      const tickModel: Pick<ExecutionTarget, "provider" | "modelId"> | undefined =
        servedTarget.provider === undefined && servedTarget.modelId === undefined
          ? undefined
          : omitUndefined({ provider: servedTarget.provider, modelId: servedTarget.modelId });

      // Non-streaming path: synthesize summary model events from the
      // result so consumers subscribed to `message` / `content` /
      // `tool-call` events see the model's output. The streaming
      // path skips this — the adapter emitted them already.
      if (!wantsStreaming) {
        let blockIndex = 0;
        for (const block of result.output) {
          yield* input.emit({
            kind: "model",
            tick: tickIndex,
            delta: stampInternal({ type: "content", blockIndex, content: block }),
          });
          blockIndex += 1;
        }
        for (const tc of result.toolCalls ?? []) {
          yield* input.emit({
            kind: "model",
            tick: tickIndex,
            delta: stampInternal({
              type: "tool-call",
              callId: tc.id,
              name: tc.name,
              input: tc.input as Readonly<Record<string, unknown>>,
            }),
          });
        }
        yield* input.emit({
          kind: "model",
          tick: tickIndex,
          delta: {
            type: "message-end",
            stopReason: result.stopReason,
            usage: result.usage ?? zeroUsage(),
          },
        });
      }

      // 3. Tool dispatch — every entry in result.toolCalls is a request
      // for Agentick to invoke (provider-side tools come back as
      // tool_result blocks in result.output and don't appear here). Each
      // dispatch composes in-fiber via `.fx`; a HARD throw lands on the
      // twin's E channel and `Effect.either` catches it into a failed
      // tool result (the run survives).
      //
      // Stage 5 — a tick's tool calls dispatch CONCURRENTLY
      // (`input.toolConcurrency`, default "unbounded"). `Effect.all`
      // preserves call-order in the results array regardless of
      // concurrency (so persistence + the model's next-tick view are
      // deterministic); only the per-tool lifecycle EVENTS interleave.
      // Abort / timeout tears down every in-flight tool fiber — each
      // carries `execSignal`, and `Effect.all` propagates interruption.
      //
      // §B2 sibling-calls-first: when the model calls the structured-output
      // terminal tool ALONGSIDE real tools in one tick, the real calls
      // dispatch normally (results captured), the terminal call is FILTERED
      // out of the dispatch set (it was never registered — dispatch would be a
      // ToolHandlerMissing error), its raw input is captured, and a synthesized
      // tool_result is emitted LAST so the persisted timeline pairs the
      // terminal tool_use. Detection is by name, from the resolved spec.
      const allToolCalls: readonly ToolCall[] = result.toolCalls ?? [];
      const internalCallIds = new Set(
        allToolCalls.filter((tc) => isInternalTool(tc.name)).map((tc) => tc.id),
      );
      const terminalCall =
        terminalStrategy === "tool" && outputSpec !== undefined
          ? allToolCalls.find((tc) => tc.name === outputSpec.toolName)
          : undefined;
      const toolCalls: readonly ToolCall[] =
        terminalCall !== undefined
          ? allToolCalls.filter((tc) => tc !== terminalCall)
          : allToolCalls;
      const dispatchOne = (tc: ToolCall): Effect.Effect<LoopToolResult, never, never> =>
        Effect.gen(function* () {
          const startedAt = Date.now();
          // Tool rung (backlog F): resolve the called tool's `internal` from the
          // run's registry; the result carries it, and the session's append ORs
          // it with execution/tick-internal. (The `tool_use` block stamp is the
          // block-level follow-on.)
          const toolInternal = isInternalTool(tc.name);
          // The `useOnToolStart` / `useOnToolEnd` projection (incl. the
          // eager model self-narration read) rides the tool executor's
          // OWN `tool:dispatch` command hooks (ADR 89 §4) — the
          // session's forwarder, not a loop feed.
          // TODO(label-at-start): a UI wants the call's label HERE, not at
          // the end. It is not available: `ToolPresentation` is resolved
          // inside the dispatch against the VALIDATED input (tool-executor
          // `dispatchBody`), so it rides `tool-dispatch-end` / `tool-dispatch`
          // instead. Supplying it here would need the loop to read the
          // registry declaration and resolve `displaySummary` itself — a
          // second, divergent resolution path for the same fact. If this is
          // worth solving, the shape is the EXECUTOR emitting its own
          // start-side event once the input validates, not the loop guessing.
          yield* input.emit({
            kind: "tool-dispatch-start",
            tick: tickIndex,
            callId: tc.id,
            name: tc.name,
            via: "model",
            ...(toolInternal ? { internal: true } : {}),
          });
          const dispatched = yield* Effect.either(
            input.toolExecutor.fx.dispatch({
              toolCallId: tc.id,
              name: tc.name,
              input: tc.input,
              context: {
                via: "model",
                sessionId: input.sessionId,
                executionId,
                tickId,
                // Carries to the relay, so a client-handled call is addressed
                // back to the connection that asked for this turn.
                ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
                ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
                // The shape this send is bound to, surfaced to handlers as
                // `ctx.responseFormat` so a completion tool can read it.
                ...(input.responseFormat !== undefined
                  ? { responseFormat: input.responseFormat }
                  : {}),
              },
              // Structured cancellation (Stage 5) — an in-flight tool
              // handler tears down when abort()/timeout fires (the tool
              // executor honors `DispatchInput.signal`).
              signal: execSignal,
            }),
          );
          if (Either.isRight(dispatched)) {
            const ok = dispatched.right;
            const durationMs = ok.durationMs ?? Date.now() - startedAt;
            // ADR 70 — `DispatchResult.succeeded` retired for `isError`
            // (soft/domain error). A resolved dispatch is a success unless
            // it flags a soft error; HARD failures reject (caught below).
            const dispatchSucceeded = ok.isError !== true;
            // Presentation + result metadata are resolved INSIDE the dispatch
            // (the executor holds the validated input and the model's
            // narration), so they ride the two post-dispatch events only —
            // `tool-dispatch-start` fires before either exists.
            yield* input.emit({
              kind: "tool-dispatch-end",
              tick: tickIndex,
              callId: tc.id,
              name: tc.name,
              outcome: dispatchSucceeded ? "succeeded" : "failed",
              durationMs,
              ...(toolInternal ? { internal: true } : {}),
              ...omitUndefined({ presentation: ok.presentation }),
            });
            yield* input.emit({
              kind: "tool-dispatch",
              tick: tickIndex,
              callId: tc.id,
              name: tc.name,
              content: ok.content,
              succeeded: dispatchSucceeded,
              durationMs,
              ...(toolInternal ? { internal: true } : {}),
              ...omitUndefined({ presentation: ok.presentation, metadata: ok.metadata }),
            });
            return {
              toolCallId: tc.id,
              toolName: tc.name,
              succeeded: dispatchSucceeded,
              content: ok.content,
              durationMs,
              startedAt,
              ...(toolInternal ? { internal: true } : {}),
            };
          }
          const err = dispatched.left;
          const durationMs = Date.now() - startedAt;
          // The paired `tool_result` IS the model's feedback loop (ADR 99 slice
          // 4b) — persisted with `is_error` and an EMPTY body, it told the model
          // only that something went wrong, and it could not self-correct.
          const content: readonly ContentBlock[] = [blocks.text(failedDispatchText(tc.name, err))];
          yield* input.emit({
            kind: "tool-dispatch-end",
            tick: tickIndex,
            callId: tc.id,
            name: tc.name,
            outcome: "failed",
            durationMs,
            ...(toolInternal ? { internal: true } : {}),
          });
          yield* input.emit({
            kind: "tool-dispatch",
            tick: tickIndex,
            callId: tc.id,
            name: tc.name,
            content,
            succeeded: false,
            durationMs,
            isError: true,
            ...(toolInternal ? { internal: true } : {}),
          });
          return {
            toolCallId: tc.id,
            toolName: tc.name,
            succeeded: false,
            content,
            durationMs,
            startedAt,
            error: err,
            ...(toolInternal ? { internal: true } : {}),
          };
        });

      const dispatchedResults =
        toolCalls.length > 0
          ? yield* Effect.all(toolCalls.map(dispatchOne), {
              concurrency: input.toolConcurrency ?? "unbounded",
            })
          : [];
      const tickToolResults: LoopToolResult[] = [...dispatchedResults];

      // §B2 terminal capture — processed LAST (after sibling dispatch). Capture
      // the RAW input (the SESSION validates against the retained schema), and
      // synthesize a succeeded tool_result flowing the SAME apply path as real
      // results so the persisted timeline pairs the terminal tool_use — a
      // dangling tool_use with no tool_result breaks the next send on providers
      // that enforce pairing.
      let terminalCapture: { readonly toolName: string; readonly input: unknown } | undefined;
      if (terminalCall !== undefined && outputSpec !== undefined) {
        terminalCapture = { toolName: outputSpec.toolName, input: terminalCall.input };
        yield* input.emit({
          kind: "tool-dispatch",
          tick: tickIndex,
          callId: terminalCall.id,
          name: terminalCall.name,
          content: TERMINAL_RESULT_CONTENT,
          succeeded: true,
          durationMs: 0,
        });
        tickToolResults.push({
          toolCallId: terminalCall.id,
          toolName: terminalCall.name,
          succeeded: true,
          content: TERMINAL_RESULT_CONTENT,
          durationMs: 0,
        });
      }

      // 4. State application — the session harness's apply commands,
      // composed in-fiber via `.fx`. NoopStateApplicator records nothing;
      // the real session harness writes timeline entries here so the next
      // render sees them.
      // usage-cost.md §5 — the stamp rides the apply so the session can
      // write `cost` + `model` onto the generation's timeline entry. That
      // durable record is the point: a restored session that knows its
      // token counts but not what they cost is the defect this closes.
      // Block rung (backlog F): the `tool_use` block of an internal call is
      // stamped on the assistant message the session persists, so a client
      // that renders from blocks alone can hide it without pairing results.
      const output =
        internalCallIds.size === 0
          ? result.output
          : result.output.map((block) =>
              block.type === "tool_use" && internalCallIds.has(block.toolUseId)
                ? { ...block, metadata: { ...block.metadata, internal: true } }
                : block,
            );
      yield* input.stateApplicator.fx.applyExecutorResult({
        sessionId: input.sessionId,
        executionId,
        tickId,
        tickIndex,
        result: {
          ...result,
          output,
          ...omitUndefined({ cost: tickCost, model: tickModel }),
        },
      });
      if (tickToolResults.length > 0) {
        yield* input.stateApplicator.fx.applyToolResults({
          sessionId: input.sessionId,
          executionId,
          tickId,
          tickIndex,
          results: tickToolResults,
        });
      }

      // 5. Build the typed `TickResult` (ADR 67). `provisionalContinue` is
      // the loop's INTRINSIC default disposition (tool_use with pending
      // calls → keep ticking), computed BEFORE the session's predicates run
      // (in the DECIDE, OUTSIDE this command). It rides the `TickResult` as
      // `shouldContinue` so a gate/steering predicate can read "would the
      // loop otherwise stop?" and hold it open.
      // **Tool calls in the response mean the loop continues, whatever the
      // provider called its stop reason.** A tick that asked for tools has not
      // finished answering: either results are waiting for a model that has
      // never seen them, or the calls produced nothing and the model is owed
      // that fact. Ending the execution there strands work that already
      // happened and already cost money, and forces the USER to send another
      // message to make the agent look at what it just fetched.
      //
      // Keying this on `stopReason === "tool_use"` made the invariant a
      // property of the ADAPTER's vocabulary instead of the loop's own state.
      // Gemini has no tool-use finish reason — it returns `STOP` with
      // `functionCall` parts in the same candidate — so every Google tool call
      // ended its execution, while anthropic/openai/ai-sdk all report
      // `tool_use` and worked. One provider broken, and no provider-agnostic
      // test could see it.
      //
      // This is safe as an unconditional disposition because it is the LOWEST
      // tier of the resolution in the DECIDE: a terminal tool call
      // (`terminalCapture`) and a gate `stop` both short-circuit it to false
      // before it is read, and `maxTicks` bounds it either way. So "tool calls
      // continue" never overrides a deliberate stop — it only stops the loop
      // from inventing one out of a provider's finish word.
      const provisionalContinue = (result.toolCalls?.length ?? 0) > 0 || tickToolResults.length > 0;
      const tickResult: TickResult = {
        executionId,
        sessionId: input.sessionId,
        tickId,
        tickIndex,
        executorTerminal,
        toolResults: tickToolResults,
        shouldContinue: provisionalContinue,
        consecutiveFailures: 0,
        stopReason: result.stopReason,
        advertisedTools: modelTools.map((tool) => tool.name),
        // usage-cost.md §5 — the stamp, surfaced for the run-execution
        // continuation to fold (§7) and emit on the tick events. Absent
        // `cost` = UNPRICED; the fold counts it, never zeroes it.
        ...omitUndefined({ cost: tickCost, model: tickModel }),
        // §B2 — surface the resolved strategy (so the run-execution
        // continuation can decide the forced wrap-up tick), the resolved
        // terminal tool name (for the wrap-up `toolChoice`), and the raw
        // terminal capture (lifted onto the ExecutionRunResult + forcing a
        // steer-proof stop).
        ...(terminalStrategy !== undefined ? { terminalStrategy } : {}),
        ...(terminalStrategy === "tool" && outputSpec !== undefined
          ? { terminalToolName: outputSpec.toolName }
          : {}),
        ...(terminalCapture !== undefined ? { terminalCapture } : {}),
        // §B3 fix #3 — lift the RESOLVED output schema (send-level OR
        // tree-resolved) so the run-execution continuation validates the
        // capture / final text loop-side (the loop is the validation
        // authority) and surfaces the validated value on
        // ExecutionRunResult.data.
        ...(outputSpec !== undefined ? { resolvedOutputSchema: outputSpec.schema } : {}),
      };

      // ADR 67 §"flip the tick-end order" — the SETTLE now rides the
      // command cascade (ADR 89 §4): the session's `onAfterLoopTick`
      // forwarder dispatches the tick-end lifecycle event (tree settle +
      // `useOnTickEnd` effects) over this returned `TickResult`, AWAITED
      // in-cascade BEFORE the command terminal resolves — so the DECIDE
      // (run in the run-execution continuation, after the terminal) still
      // reads SETTLED state. Settle IN (the hook), decide OUT.
      return tickResult;
    });
  }
}

// ============================================================================
// helpers
// ============================================================================

/**
 * Synthesized content for the terminal tool's `tool_result`. The call is
 * the completion event; there is no handler to run, so the result is a fixed
 * acknowledgement that pairs the tool_use in the persisted timeline.
 */
const TERMINAL_RESULT_CONTENT: readonly ContentBlock[] = [blocks.text("Result recorded.")];

/**
 * Derive an {@link OutputSpec} from the tree-level `<Output>` declaration
 * — the first entry (multi-output is rejected upstream). Returns
 * undefined when the tree declares no output, or an output with no schema
 * (nothing to extract).
 */
function outputSpecFromTree(
  outputs: readonly import("@agentick/spec").OutputDeclaration[],
): OutputSpec | undefined {
  const decl = outputs[0];
  if (decl?.schema === undefined) return undefined;
  return {
    toolName: decl.name ?? DEFAULT_TERMINAL_TOOL_NAME,
    ...(decl.description !== undefined ? { description: decl.description } : {}),
    schema: decl.schema,
    strategy: decl.strategy ?? "auto",
  };
}

/**
 * Fold a streaming model call's error into the SAME terminal vocabulary the
 * non-streaming `fx.run` path returns.
 *
 * `fx.run` returns a rich `ExecutorTerminal` — `canceled` for an abort, `vetoed`
 * for a guard verdict, `failed` for a provider rejection — while `fx.executeStream`
 * signals all three on its error channel. Collapsing that channel to `failed`
 * meant an aborted stream was reported as a model failure and a vetoed one
 * likewise: two outcomes the loop already distinguishes everywhere else,
 * flattened on the path production actually takes.
 */
function streamTerminal(cause: unknown): ExecutorTerminal<LanguageModelExecutionResult> {
  // A guard veto (or a replayed cancel) reaches the caller as an
  // `OperationOutcomeError` carrying the terminal the substrate already settled
  // on. Read it structurally — the same discipline the model-executor's
  // `operationOutcomeToTerminal` uses, and the reason this needs no dependency
  // on that package.
  const settled = (cause as { readonly terminal?: TerminalEvent } | null | undefined)?.terminal;
  if (settled?.outcome === "vetoed" || settled?.outcome === "canceled") {
    return {
      outcome: settled.outcome,
      ...(settled.reason !== undefined ? { reason: settled.reason } : {}),
    };
  }
  if (cause instanceof ProviderAborted) {
    return { outcome: "canceled", ...(cause.reason !== undefined ? { reason: cause.reason } : {}) };
  }
  // An adapter that already classified the failure (ADR 99 slice 1) keeps its
  // `_tag` — wrapping would flatten every class into `ProviderRejected`, which
  // is exactly the distinction recovery policy reads.
  if (isExecuteError(cause)) return { outcome: "failed", error: cause };
  if (cause instanceof ProjectionFailed || cause instanceof NormalizationFailed) {
    return { outcome: "failed", error: cause };
  }
  return { outcome: "failed", error: new ProviderRejected({ cause }) };
}

/** A guard's veto reads to the model as the tool executor's admission veto does. */
function failedDispatchText(name: string, cause: unknown): string {
  const settled = (cause as { readonly terminal?: TerminalEvent } | null | undefined)?.terminal;
  if (settled?.outcome !== "vetoed") return reasonOf(cause);
  return settled.reason
    ? `Tool "${name}" not permitted: ${settled.reason}`
    : `Tool "${name}" not permitted for this turn.`;
}

/**
 * Build a `TickResult` for a tick whose model executor did NOT succeed
 * (failed / canceled / vetoed). `toolResults` is empty and
 * `shouldContinue` false. A `failed` terminal reaches the run-execution
 * DECIDE carrying `consecutiveFailures` so a policy can
 * re-issue the tick; `canceled` / `vetoed` break out before the fold.
 */
function failedTickResult(
  input: TickInput,
  executorTerminal: ExecutorTerminal<LanguageModelExecutionResult>,
): TickResult {
  return {
    executionId: input.executionId,
    sessionId: input.sessionId,
    tickId: input.tickId,
    tickIndex: input.tickIndex,
    executorTerminal,
    toolResults: [],
    shouldContinue: false,
    consecutiveFailures:
      executorTerminal.outcome === "failed" ? (input.consecutiveFailures ?? 0) + 1 : 0,
  };
}

function registeredOf(input: TickInput): RegisteredModel | undefined {
  return input.modelExecutor !== undefined && input.target !== undefined
    ? {
        modelExecutor: input.modelExecutor,
        target: input.target,
      }
    : undefined;
}

function sameModel(a: RegisteredModel | undefined, b: RegisteredModel | undefined): boolean {
  return a?.modelExecutor === b?.modelExecutor && a?.target === b?.target;
}

const unstableModelDiagnostic: ReconcileDiagnostic = {
  severity: "warning",
  code: "MODEL_RESOLUTION_UNSTABLE",
  message:
    "The tree declared a different model after re-rendering with the resolved one; " +
    "the step runs the resolved model. Derive the tree's model declaration from state, " +
    "not from the resolved model.",
};

function sameToolNames(a: readonly ToolInfo[], b: readonly ToolInfo[]): boolean {
  if (a.length !== b.length) return false;
  const names = new Set(a.map((t) => t.name));
  return b.every((t) => names.has(t.name));
}
