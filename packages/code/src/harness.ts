/**
 * `CodeHarness` — `BaseHarness<"code">` holding one {@link Runtime}.
 *
 * The harness owns the operation and nothing else. `code:execute` is a
 * declared command, so every program the model runs is journaled with
 * its source, its digest and its binding NAMES, is wrapped by the interceptor
 * cascade, and is vetoable by `guard({ codeExecute })` before the provider is
 * touched. What the program can reach, what language it is written in and how
 * it is contained are the provider's business.
 *
 * **Abort reaches the program, not just the Promise.** The operation fiber's
 * signal is threaded into the provider call, so interrupting the enclosing op
 * tears the program down instead of abandoning it; a caller's own
 * `CodeContextOptions.signal` merges with it. A stopped program raises
 * `CodeAborted` — cancellation is not an answer, so it is not an outcome.
 *
 * `createContext` carries required binding FUNCTIONS, so it stays a plain
 * in-process method — and `dispose` stays with it, because
 * splitting a lifecycle pair across two mechanisms buys an op no guard would
 * ever veto.
 *
 * `code:execute` is `exposure: "internal"`: reachable in-process, never
 * addressable from the inbox or the wire. A default RUNTIME is fine — it runs
 * with the trust the host process already has — where a remotely-addressable
 * eval verb would hand that trust to whoever reaches the wire.
 *
 * @see ./contract.ts
 */

import { Effect } from "effect";
import { BaseHarness, generateId, type BaseHarnessOptions } from "@agentick/runtime";
import type {
  EventBus,
  MessageEnvelope,
  MessageHandlerError,
  MessageInbox,
  OperationJournal,
  SessionInstaller,
} from "@agentick/spec";
import { HandlerError } from "@agentick/spec";
import { mergeAbortSignals, mergeLayered, omitUndefined } from "@agentick/utils";

import { bindingNames } from "./bindings.js";
import { sha256Hex } from "./code-hash.js";
import { CODE_BUDGET_KEYS } from "./contract.js";
import type {
  Code,
  CodeBindings,
  CodeBudgets,
  CodeCapabilities,
  CodeContext,
  CodeContextOptions,
  CodeExecuteInput,
  CodeExecuteOptions,
  CodeExecuteRequest,
  CodeExecuteResult,
  CodeFx,
  CodeOneShotInput,
  CodeResumeInput,
  CodeResumeRequest,
  CodeRuntimeContext,
  CodeEngineState,
  CodeStateReference,
  CodeStateStore,
  CodeSuspended,
  CodeSuspendedState,
  Runtime,
  RuntimeProvider,
} from "./contract.js";
import { isRuntimeProvider } from "./contract.js";
import {
  CodeAborted,
  CodeBudgetUnsupported,
  CodeContextDisposed,
  CodeHarnessClosed,
  CodeProviderMissing,
  CodeResultInvalid,
  CodeRuntimeAlreadyBound,
  CodeRuntimeFailed,
  CodeStateIncompatible,
  CodeStateMalformed,
  CodeStateUnavailable,
  CodeSuspendRefused,
  CodeSuspendUnsupported,
  type CodeErrorChannel,
  type CodeRuntimePhase,
} from "./errors.js";

const SURFACE = "code" as const;

/**
 * One config layer over another, absent layers passed through untouched.
 * `mergeLayered` alone would turn "neither was set" into `{}`, and an empty
 * budget bag is a different audit record from no budget bag at all.
 */
function layered<T extends object>(base: T | undefined, over: T | undefined): T | undefined {
  if (base === undefined) return over;
  if (over === undefined) return base;
  return mergeLayered<T>(base, over);
}

const DISPOSE_ABORT_REASON = "the code context was disposed";

/** `suspend` reports that the execution settled; how it settled is `execute`'s to report. */
function settledEitherWay(): void {}

/**
 * A middleware changed the program between the request and the execution. The
 * journal names both digests and carries the source that actually ran.
 */
export const CODE_EXECUTE_REWRITTEN = "code:execute:rewritten";

// ADR 80/83 — typing the verb mints `onBeforeCodeExecute` / `onAfterCodeExecute`
// on the derived hooks surface. Generics are the declaration site's.
declare module "@agentick/runtime" {
  interface CommandRegistry {
    "code:execute": { input: CodeExecuteInput; output: CodeExecuteResult };
    "code:resume": { input: CodeResumeInput; output: CodeExecuteResult };
  }
}

export interface CodeHarnessOptions extends BaseHarnessOptions<unknown, "code"> {
  /**
   * The engine. Optional: the harness is always present and INERT until one is
   * configured, so a session can carry `code` at zero cost and an adopter can
   * bind late via {@link CodeHarness.bindRuntime}.
   *
   * A live {@link Runtime} is bound eagerly (the live-instance arm), so
   * its capabilities are legible at once. A {@link RuntimeProvider} is resolved
   * LAZILY — once, on the first `createContext` — so a placed engine reaches
   * the session's sandbox after every namespace has registered.
   */
  readonly runtime?: Runtime | RuntimeProvider;
  /**
   * Passed to {@link RuntimeProvider.resolve} at first use. Present whenever a
   * provider is configured through `withCode`; a session-blind provider ignores
   * it.
   */
  readonly installer?: SessionInstaller;
  /** The BASE context every program on this harness gets. */
  readonly bindings?: CodeBindings;
  /** Base ceilings, overridden per key at `createContext`. */
  readonly budgets?: CodeBudgets;
  /** Where suspended states live; without one, they ride the journal. */
  readonly stateStore?: CodeStateStore;
}

/**
 * A context this harness opened: the live provider object and the caller's
 * signal, which are the two things that must NOT reach the journal, plus the
 * audit facts that must.
 */
interface OpenContext {
  readonly runtimeContext: CodeRuntimeContext;
  readonly bindings: readonly string[];
  readonly budgets?: CodeBudgets;
  /** The harness's own door onto this context's work — what dispose/close fire. */
  readonly abort: AbortController;
  /** Caller's signal merged with {@link abort}: one signal the provider sees. */
  readonly signal: AbortSignal;
  /**
   * Tail of this context's execution chain. Every `execute` links onto it
   * SYNCHRONOUSLY, which is what makes executions serial (M9) and what lets
   * dispose await work that was issued before it.
   */
  queue: Promise<void>;
  /** The provider's answer to the execution running now — what `suspend` waits out. */
  running: Promise<unknown> | undefined;
  disposed: boolean;
}

export class CodeHarness extends BaseHarness<typeof SURFACE> implements Code {
  private runtime: Runtime | undefined;
  private readonly provider: RuntimeProvider | undefined;
  private readonly installer: SessionInstaller | undefined;
  /**
   * The engine's capabilities, cached at install (sandbox-free). Present once a
   * runtime is bound or {@link prepareCapabilities} has run; `undefined` on a
   * bare, unbound harness.
   */
  private capabilitiesCache: CodeCapabilities | undefined;
  /** The one lazy resolution — memoized so `resolve` runs exactly once. */
  private resolution: Promise<Runtime> | undefined;
  private readonly baseBindings: CodeBindings | undefined;
  private readonly baseBudgets: CodeBudgets | undefined;
  private readonly stateStore: CodeStateStore | undefined;
  private closed = false;
  private readonly contexts = new Map<string, OpenContext>();

  private readonly executeCommand: (input: CodeExecuteInput) => Promise<CodeExecuteResult>;
  private readonly resumeCommand: (input: CodeResumeInput) => Promise<CodeExecuteResult>;

  get id(): string {
    return this.scopeId;
  }

  constructor(
    scopeId: string,
    journal: OperationJournal,
    bus: EventBus,
    inbox: MessageInbox,
    options: CodeHarnessOptions = {},
  ) {
    super(SURFACE, scopeId, journal, bus, inbox, options);
    // ADR 42 — a live instance binds now (its caps legible at once); a provider
    // resolves on first use, its caps prepared sandbox-free at install.
    if (isRuntimeProvider(options.runtime)) {
      this.provider = options.runtime;
    } else {
      this.runtime = options.runtime;
      this.capabilitiesCache = options.runtime?.capabilities;
    }
    this.installer = options.installer;
    this.baseBindings = options.bindings;
    this.baseBudgets = options.budgets;
    this.stateStore = options.stateStore;
    this.executeCommand = this.command({
      name: "code:execute",
      exposure: "internal",
      description: "Run model-authored source in an open code context.",
      // The context is a routing dimension of its own: one session can hold
      // several, so `sessionId` cannot separate their executions.
      scope: (input: CodeExecuteInput) => ({ codeContextId: input.contextId }),
      handler: (input: CodeExecuteInput) => this.applyExecute(input),
    });
    // A continuation runs code too, so it is its own op: journaled, and vetoable by
    // `guard({ codeResume })`. A guard on `codeExecute` sees only programs as written.
    this.resumeCommand = this.command({
      name: "code:resume",
      exposure: "internal",
      description: "Continue a suspended execution in an open code context.",
      scope: (input: CodeResumeInput) => ({ codeContextId: input.contextId }),
      handler: (input: CodeResumeInput) => this.dispatchResume(input),
    });
  }

  /**
   * Bind the provider — ONCE. The seam exists for the window between building
   * an adopter-owned harness and choosing what will run its code; it is not a
   * swap, because replacing a runtime under open contexts would leave half of
   * them on the old provider and every audit record naming one the reader
   * cannot map back to an execution.
   *
   * @throws {CodeRuntimeAlreadyBound}
   */
  bindRuntime(runtime: Runtime): void {
    if (this.runtime !== undefined) {
      throw new CodeRuntimeAlreadyBound({ provider: this.runtime.capabilities.name });
    }
    if (this.provider !== undefined) {
      throw new CodeRuntimeAlreadyBound({ provider: "configured provider" });
    }
    this.runtime = runtime;
    this.capabilitiesCache = runtime.capabilities;
  }

  hasRuntime(): boolean {
    return this.runtime !== undefined || this.provider !== undefined;
  }

  /**
   * Prepare the engine's capabilities so {@link capabilities} is a sync read.
   * Called once by `withCode` at install: it resolves the ENGINE's caps
   * (sandbox-free, spawn-free — a placed engine reports the same caps jailed or
   * not) and caches them. Idempotent; a no-op once a runtime is bound.
   *
   * Kept apart from {@link ensureRuntime} on purpose: the full session runtime —
   * which adopts the sandbox — stays lazy until the first `createContext`, while
   * caps, which no sandbox affects, are known up front.
   *
   * @throws {CodeProviderMissing} the default engine could not be resolved.
   */
  async prepareCapabilities(): Promise<void> {
    if (this.capabilitiesCache !== undefined || this.provider === undefined) return;
    this.capabilitiesCache = await this.provider.capabilities();
  }

  /**
   * The engine, resolving the provider on the first call and caching it for the
   * session. A live-bound runtime is returned straight; a configured provider's
   * `resolve` runs exactly once (M: lazy, once) even under concurrent first
   * executions, because the promise itself is the memo.
   */
  private ensureRuntime(): Promise<Runtime> {
    if (this.runtime !== undefined) return Promise.resolve(this.runtime);
    if (this.provider === undefined) return Promise.reject(new CodeProviderMissing());
    this.resolution ??= Promise.resolve(
      this.provider.resolve(this.installer as SessionInstaller),
    ).then((runtime) => {
      this.runtime = runtime;
      return runtime;
    });
    return this.resolution;
  }

  capabilities(): CodeCapabilities {
    if (this.capabilitiesCache === undefined) throw new CodeProviderMissing();
    return this.capabilitiesCache;
  }

  /**
   * The Effect twin — hand-authored rather than proxied straight onto the
   * command, because the command's input IS the audit record and a caller must
   * not be able to write it. `fx.execute` takes only the context and the
   * source, then derives the digest, the binding names and the budgets from
   * the open context exactly as the Promise door does. Both doors converge on
   * one internal command, so there is no path that journals a program's
   * description without deriving it.
   */
  get fx(): CodeFx {
    return this.fxProxy({
      execute: ((request: CodeExecuteRequest) =>
        this.queuedEffect(request.contextId, "code:execute", (open) =>
          this.auditInput(open, request.contextId, request.source),
        )) as never,
      resume: ((request: CodeResumeRequest) =>
        this.queuedEffect(request.contextId, "code:resume", (open) =>
          this.resumeAudit(open, request.contextId, request.state),
        )) as never,
    }) as unknown as CodeFx;
  }

  private queuedEffect<I>(
    contextId: string,
    command: "code:execute" | "code:resume",
    audit: (open: OpenContext) => Promise<I>,
  ) {
    return Effect.gen(this, function* () {
      const open = this.openFor(contextId);
      // Same queue the Promise door uses, so ordering holds across both.
      const release = yield* Effect.promise(() => this.acquireTurn(open));
      const input = yield* Effect.promise(() => audit(open));
      // `commandEffect`, NOT the Promise method: the twin exists so the op
      // parents under the CALLER's fiber. Going through the facade would
      // re-enter Effect on a fresh root, and an interrupt upstream would
      // never reach the running program.
      return yield* this.commandEffect<I, CodeExecuteResult, CodeErrorChannel>(command, input).pipe(
        Effect.ensuring(Effect.sync(release)),
      );
    });
  }

  // ─────────── Context lifecycle (plain methods — ADR 51 §1.2) ───────────

  async createContext(options: CodeContextOptions = {}): Promise<CodeContext> {
    if (this.closed) throw new CodeHarnessClosed({ harnessId: this.scopeId });
    const runtime = await this.ensureRuntime();
    // The definition's layer is the BASE and this context's is the override,
    // so everything downstream — the ceiling check, the audit names, the
    // provider — sees one merged context rather than two half-configs.
    const settings: CodeContextOptions = {
      ...options,
      ...omitUndefined({
        bindings: layered(this.baseBindings, options.bindings),
        budgets: layered(this.baseBudgets, options.budgets),
      }),
    };
    this.assertBudgetsEnforceable(runtime, settings.budgets);
    // Names are validated BEFORE the provider is touched: a rejected binding
    // must not leave a live context behind.
    const names = bindingNames(settings.bindings);

    const id = `code-ctx-${generateId()}`;
    const runtimeContext = await this.openRuntimeContext(runtime, settings);
    const abort = new AbortController();
    this.contexts.set(id, {
      runtimeContext,
      bindings: names,
      abort,
      // ONE signal for the provider: the caller's door and the harness's.
      signal: mergeAbortSignals(options.signal, abort.signal) ?? abort.signal,
      queue: Promise.resolve(),
      running: undefined,
      disposed: false,
      ...omitUndefined({ budgets: settings.budgets }),
    });
    return {
      id,
      bindings: names,
      execute: (source: string) => this.executeIn(id, source),
      suspend: () => this.suspendIn(id),
      resume: (state: CodeSuspendedState) => this.resumeIn(id, state),
      dispose: () => this.disposeContext(id),
    };
  }

  /**
   * One-shot: a context opened, used once, disposed whatever the outcome.
   *
   * The RESULT wins. A teardown that fails after the program answered must not
   * turn a good answer into a rejection — the caller asked for the program's
   * value, and the provider's disposal trouble is an operational fact reported
   * on the log, loudly, rather than a reason to discard it.
   */
  async execute(input: CodeOneShotInput): Promise<CodeExecuteResult> {
    const { source, ...options } = input;
    const context = await this.createContext(options);
    let answered = false;
    try {
      const result = await context.execute(source);
      answered = true;
      return result;
    } finally {
      await context.dispose().catch((cause: unknown) => {
        if (!answered) throw cause;
        this.reportDisposeFailure(context.id, cause);
      });
    }
  }

  /**
   * A disposal that failed AFTER the program answered. Logged rather than
   * thrown (the answer wins) and never swallowed silently — a provider leaking
   * contexts is exactly the kind of slow failure that only shows up in a log.
   */
  private reportDisposeFailure(contextId: string, cause: unknown): void {
    this.deriveOperationCtx(this.parentScope ?? {}).log.warn(
      {
        msg: "code context disposal failed after the program answered",
        contextId,
        provider: this.providerName(),
        error: String(cause),
      },
      "@agentick/code",
    );
  }

  // ─────────── Command body ───────────

  /**
   * The `tryPromise` callback's parameter is the OPERATION FIBER's signal, so
   * interrupting the enclosing op — a cancelled turn, an aborted tool dispatch
   * — reaches the running program instead of leaving it orphaned behind a
   * settled Promise. Merged with the caller's context signal so the provider
   * honors both through one parameter.
   */
  private applyExecute(
    input: CodeExecuteInput,
  ): Effect.Effect<CodeExecuteResult, CodeErrorChannel, never> {
    return Effect.gen(this, function* () {
      yield* this.recordRewrite(input);
      return yield* this.dispatchExecute(input);
    });
  }

  /**
   * The digest of what will ACTUALLY run.
   *
   * `requested` is published before the interceptor cascade, so its payload is
   * the program as ASKED FOR — which is the right meaning for that phase and
   * the wrong one for an auditor once a middleware rewrites `source` (a lint
   * autofix, a transform). This is the only place that sees the final string,
   * so it is the only place that can tell the truth about it: a rewrite emits
   * its own event carrying the executed source and both digests. No event means
   * the requested envelope IS what ran, and that absence is the guarantee.
   */
  private recordRewrite(input: CodeExecuteInput): Effect.Effect<void, never, never> {
    return Effect.gen(this, function* () {
      const executed = yield* Effect.promise(() => sha256Hex(input.source));
      if (executed === input.codeHash) return;
      yield* this.emit({
        name: CODE_EXECUTE_REWRITTEN,
        phase: "terminal",
        outcome: "succeeded",
        scope: { ...(this.parentScope ?? {}), codeContextId: input.contextId },
        payload: {
          contextId: input.contextId,
          requestedHash: input.codeHash,
          executedHash: executed,
          source: input.source,
        },
      }).pipe(Effect.orDie);
    });
  }

  private dispatchExecute(
    input: CodeExecuteInput,
  ): Effect.Effect<CodeExecuteResult, CodeErrorChannel, never> {
    return this.dispatch(input.contextId, "execute", (context, options) =>
      context.execute(input.source, options),
    );
  }

  /**
   * Refused before the provider is touched when the engine cannot suspend, or did not write
   * this state — the provider is promised only states its own name wrote.
   */
  private dispatchResume(
    input: CodeResumeInput,
  ): Effect.Effect<CodeExecuteResult, CodeErrorChannel, never> {
    return Effect.suspend(() => {
      const provider = this.providerName();
      if (this.capabilitiesCache?.suspends !== true) {
        return Effect.fail(new CodeSuspendUnsupported({ provider }));
      }
      if (input.state.engine !== provider) {
        return Effect.fail(new CodeStateIncompatible({ provider, engine: input.state.engine }));
      }
      return this.dispatch(input.contextId, "resume", async (context, options) => {
        if (context.resume === undefined) throw new CodeSuspendUnsupported({ provider });
        return context.resume(await this.retrieved(input.state), options);
      });
    });
  }

  /**
   * A suspended result with its state put in the store, and a reference in its place — inside
   * the command, so the terminal the journal records is the reference. A store that fails to
   * keep it leaves the state in the result: losing a parked program over a storage outage is
   * the one outcome a caller cannot recover from, and the journal is where it would have gone
   * anyway.
   */
  private async kept(contextId: string, result: CodeExecuteResult): Promise<CodeExecuteResult> {
    const store = this.stateStore;
    if (store === undefined || result.outcome !== "suspended" || !("data" in result.state)) {
      return result;
    }
    const state = result.state;
    const stateHash = await sha256Hex(state.data);
    try {
      const ref = await store.put(state, { stateHash, contextId, waitingOn: result.waitingOn });
      const reference: CodeStateReference = { engine: state.engine, ref, stateHash };
      return { ...result, state: reference } satisfies CodeSuspended;
    } catch (cause) {
      this.deriveOperationCtx(this.parentScope ?? {}).log.warn(
        {
          msg: "the state store did not keep a suspended state; it stays in the result",
          contextId,
          error: String(cause),
        },
        "@agentick/code",
      );
      return result;
    }
  }

  /** The engine's state for a resume: as given, or read back through the store and checked. */
  private async retrieved(state: CodeSuspendedState): Promise<CodeEngineState> {
    if ("data" in state) return state;
    const store = this.stateStore;
    if (store === undefined) {
      throw new CodeStateUnavailable({
        ref: state.ref,
        reason: "missing",
        cause: new Error("no state store is configured"),
      });
    }
    let kept: CodeEngineState;
    try {
      kept = await store.get(state);
    } catch (cause) {
      throw new CodeStateUnavailable({ ref: state.ref, reason: "missing", cause });
    }
    if (kept.engine !== state.engine || (await sha256Hex(kept.data)) !== state.stateHash) {
      throw new CodeStateUnavailable({ ref: state.ref, reason: "mismatch" });
    }
    return kept;
  }

  private dispatch(
    contextId: string,
    phase: "execute" | "resume",
    run: (context: CodeRuntimeContext, options: CodeExecuteOptions) => Promise<CodeExecuteResult>,
  ): Effect.Effect<CodeExecuteResult, CodeErrorChannel, never> {
    return Effect.suspend(() => {
      const open = this.contexts.get(contextId);
      if (open === undefined) return Effect.fail(new CodeContextDisposed({ contextId }));
      // Abort is checked BEFORE disposal: a dispose fires the context's abort
      // and then waits, so work still queued behind it was stopped, not
      // orphaned, and `CodeAborted` is the accurate report.
      if (open.signal.aborted) return Effect.fail(this.aborted(contextId, open.signal));
      if (open.disposed) return Effect.fail(new CodeContextDisposed({ contextId }));
      return Effect.tryPromise({
        try: (fiberSignal) =>
          this.whileRunning(
            open,
            run(
              open.runtimeContext,
              omitUndefined({ signal: mergeAbortSignals(open.signal, fiberSignal) }),
            ),
          )
            .then((result) => this.normalized(result))
            .then((result) => this.kept(contextId, result)),
        // A provider that rejects on an aborted signal is reporting the abort,
        // whatever it threw to do it — so the abort wins the classification.
        catch: (cause): CodeErrorChannel =>
          open.signal.aborted
            ? this.aborted(contextId, open.signal, cause)
            : this.providerFailure(phase, cause),
      });
    });
  }

  private whileRunning<T>(open: OpenContext, running: Promise<T>): Promise<T> {
    open.running = running;
    return running.finally(() => {
      if (open.running === running) open.running = undefined;
    });
  }

  /**
   * Hold the provider to the result union (H4). A malformed answer is a
   * contract violation, so it fails as one instead of reaching a caller who
   * would switch on an `outcome` that does not exist. Only `truncated` is
   * gap-filled — an absent list unambiguously means "nothing was cut".
   */
  private normalized(result: CodeExecuteResult): CodeExecuteResult {
    const provider = this.providerName();
    const outcome = (result as { outcome?: unknown } | null | undefined)?.outcome;
    if (typeof outcome !== "string") {
      throw new CodeResultInvalid({ provider, reason: "no outcome" });
    }
    // A provider that omitted `truncated` despite the type gets the honest
    // default; anything it DID send wins, so the spread order is load-bearing.
    const filled = {
      truncated: [],
      ...(result as unknown as Record<string, unknown>),
    } as unknown as CodeExecuteResult;
    switch (filled.outcome) {
      case "returned":
        if (!("value" in filled)) {
          throw new CodeResultInvalid({ provider, reason: '"returned" carries no value' });
        }
        return filled;
      case "no-value":
        return filled;
      case "threw":
        if (typeof filled.error?.message !== "string") {
          throw new CodeResultInvalid({ provider, reason: '"threw" carries no error message' });
        }
        return filled;
      case "budget-exceeded":
        if (typeof filled.limit !== "number") {
          throw new CodeResultInvalid({ provider, reason: '"budget-exceeded" carries no limit' });
        }
        return filled;
      case "suspended":
        if (this.capabilitiesCache?.suspends !== true) {
          throw new CodeResultInvalid({
            provider,
            reason: '"suspended" from an engine that does not suspend',
          });
        }
        if (
          filled.state?.engine !== provider ||
          !("data" in filled.state) ||
          typeof filled.state.data !== "string"
        ) {
          throw new CodeResultInvalid({
            provider,
            reason: '"suspended" carries no state this engine wrote',
          });
        }
        if (!Array.isArray(filled.waitingOn)) {
          throw new CodeResultInvalid({ provider, reason: '"suspended" carries no waitingOn' });
        }
        return filled;
      default:
        throw new CodeResultInvalid({ provider, reason: `unknown outcome "${String(outcome)}"` });
    }
  }

  /** A failure already typed — by normalization, or by a provider's verdict on a state — stands. */
  private providerFailure(phase: CodeRuntimePhase, cause: unknown): CodeErrorChannel {
    if (
      cause instanceof CodeResultInvalid ||
      cause instanceof CodeStateIncompatible ||
      cause instanceof CodeStateMalformed ||
      cause instanceof CodeStateUnavailable ||
      cause instanceof CodeSuspendUnsupported
    ) {
      return cause;
    }
    return new CodeRuntimeFailed({ provider: this.providerName(), phase, cause });
  }

  private aborted(contextId: string, signal: AbortSignal, cause?: unknown): CodeAborted {
    return new CodeAborted({
      contextId,
      ...omitUndefined({
        reason: typeof signal.reason === "string" ? signal.reason : undefined,
        cause,
      }),
    });
  }

  // ─────────── Internals ───────────

  private executeIn(contextId: string, source: string): Promise<CodeExecuteResult> {
    return this.queued(contextId, async (open) =>
      this.executeCommand(await this.auditInput(open, contextId, source)),
    );
  }

  private resumeIn(contextId: string, state: CodeSuspendedState): Promise<CodeExecuteResult> {
    return this.queued(contextId, async (open) =>
      this.resumeCommand(await this.resumeAudit(open, contextId, state)),
    );
  }

  /**
   * Link an execution or a resume onto the context's chain and dispatch it.
   *
   * The link is made SYNCHRONOUSLY, before any await. That is what makes two
   * concurrent executions serial (a provider may assume it), and it is also
   * what lets `dispose` wait for work that was already issued: without it, the
   * digest computation yields the event loop, and a dispose landing in
   * that window would tear the context down under a program the caller had
   * every right to expect would run.
   */
  private async queued(
    contextId: string,
    run: (open: OpenContext) => Promise<CodeExecuteResult>,
  ): Promise<CodeExecuteResult> {
    const open = this.openFor(contextId);
    const release = await this.acquireTurn(open);
    try {
      return await run(open);
    } finally {
      release();
    }
  }

  /**
   * Stop what is running on this context, then wait for its `execute` or `resume` to settle.
   * Not queued: it acts on the execution holding the turn, and waiting for the turn would wait
   * for the very thing it was asked to stop.
   */
  private async suspendIn(contextId: string): Promise<void> {
    const open = this.openFor(contextId);
    const provider = this.providerName();
    if (this.capabilitiesCache?.suspends !== true || open.runtimeContext.suspend === undefined) {
      throw new CodeSuspendUnsupported({ provider });
    }
    const running = open.running;
    if (running === undefined) return;
    try {
      await open.runtimeContext.suspend();
    } catch (cause) {
      if (cause instanceof CodeSuspendRefused) throw cause;
      throw new CodeRuntimeFailed({ provider, phase: "suspend", cause });
    }
    await running.then(settledEitherWay, settledEitherWay);
  }

  /** The context, or the typed reason there isn't one. Shared by both doors. */
  private openFor(contextId: string): OpenContext {
    const open = this.contexts.get(contextId);
    if (open === undefined) throw new CodeContextDisposed({ contextId });
    // Abort outranks disposal: a dispose fires the abort and then waits, so
    // work stopped by it reports the accurate reason.
    if (open.signal.aborted) throw this.aborted(contextId, open.signal);
    if (open.disposed) throw new CodeContextDisposed({ contextId });
    return open;
  }

  /**
   * Take the next slot on this context's chain, returning the release.
   *
   * The slot is claimed SYNCHRONOUSLY — `open.queue` is reassigned before this
   * returns — which is what makes executions serial (M9) and what lets
   * `dispose` await work issued before it. Without the synchronous claim the
   * digest computation below yields the event loop, and a dispose landing in
   * that window would tear the context down under a program the caller had
   * every right to expect would run.
   */
  private acquireTurn(open: OpenContext): Promise<() => void> {
    const ahead = open.queue;
    let release!: () => void;
    open.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return ahead.then(() => release);
  }

  /**
   * The audit envelope. The digest and the binding names are DERIVED here
   * rather than accepted from a caller — neither door onto the command can
   * describe a program other than the one about to run.
   */
  private async auditInput(
    open: OpenContext,
    contextId: string,
    source: string,
  ): Promise<CodeExecuteInput> {
    return {
      contextId,
      source,
      codeHash: await sha256Hex(source),
      bindings: open.bindings,
      ...omitUndefined({ budgets: open.budgets }),
    };
  }

  private async resumeAudit(
    open: OpenContext,
    contextId: string,
    state: CodeSuspendedState,
  ): Promise<CodeResumeInput> {
    return {
      contextId,
      state,
      stateHash: "data" in state ? await sha256Hex(state.data) : state.stateHash,
      bindings: open.bindings,
    };
  }

  private async openRuntimeContext(
    runtime: Runtime,
    options: CodeContextOptions,
  ): Promise<CodeRuntimeContext> {
    try {
      return await runtime.createContext(options);
    } catch (cause) {
      throw new CodeRuntimeFailed({
        provider: runtime.capabilities.name,
        phase: "create-context",
        cause,
      });
    }
  }

  /**
   * Abort, drain, then tear down — one rule for both doors (`dispose` here,
   * `close` through {@link teardown}).
   *
   * The order is the whole point. Firing the abort first means an in-flight
   * program is STOPPED rather than left running against a context that is
   * about to vanish; draining means the provider's `dispose` sees no execution
   * still outstanding; and only then does the context leave the registry, so
   * work queued behind the abort reports `CodeAborted` instead of the less
   * accurate `CodeContextDisposed`.
   */
  private async disposeContext(id: string): Promise<void> {
    const open = this.contexts.get(id);
    if (open === undefined || open.disposed) return;
    open.disposed = true;
    open.abort.abort(DISPOSE_ABORT_REASON);
    await open.queue;
    try {
      await open.runtimeContext.dispose();
    } catch (cause) {
      throw new CodeRuntimeFailed({ provider: this.providerName(), phase: "dispose", cause });
    } finally {
      this.contexts.delete(id);
    }
  }

  private providerName(): string {
    return this.runtime?.capabilities.name ?? "unbound";
  }

  private assertBudgetsEnforceable(runtime: Runtime, budgets: CodeBudgets | undefined): void {
    if (budgets === undefined) return;
    for (const key of CODE_BUDGET_KEYS) {
      if (budgets[key] === undefined) continue;
      if (runtime.capabilities.enforces.includes(key)) continue;
      throw new CodeBudgetUnsupported({ budget: key, provider: runtime.capabilities.name });
    }
  }

  /**
   * Contexts outlive no harness. `closed` is set FIRST so nothing new is
   * admitted while the drain runs, then every context aborts and drains, and
   * the runtime is released only once no program is still executing against
   * it. `close()` therefore returns when the work is actually over.
   */
  protected override async teardown(): Promise<void> {
    this.closed = true;
    // A close racing a first execute must still dispose what that execute
    // resolved — await the one resolution, then tear its runtime down.
    if (this.resolution !== undefined) await this.resolution.catch(() => undefined);
    for (const id of [...this.contexts.keys()]) {
      await this.disposeContext(id).catch((cause: unknown) => {
        this.reportDisposeFailure(id, cause);
      });
    }
    await this.runtime?.dispose();
  }

  protected handleMessage(
    msg: MessageEnvelope,
  ): Effect.Effect<unknown, MessageHandlerError, never> {
    return Effect.fail(new HandlerError({ cause: `Unknown code message type: ${msg.type}` }));
  }
}
