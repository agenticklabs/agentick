/**
 * Internal eval runner — drives one invocation of a `defineEval`-
 * returned callable to completion.
 *
 * Flow per invocation:
 *   1. Call `definition.app(overrides)` to construct a fresh
 *      `AppHarness`. The thunk owns option merging; the runner does
 *      none of its own.
 *   2. Subscribe to `app.events({ name: "tool:command:dispatch" })`
 *      on both `requested` + `terminal` phases. Correlate by opId
 *      to record each dispatch's name+input (from requested) with
 *      outcome+result (from terminal).
 *   3. Build a fresh `EvalContext` (`t`) bound to this app + the
 *      assertion ledger.
 *   4. Invoke `definition.test(t)`.
 *   5. `app.closeApp()` — also stops the events subscription.
 *   6. Return the aggregated {@link EvalResult}.
 *
 * Assertions don't throw — they record into a ledger that the
 * result exposes. Adopters who want fail-fast can check
 * `result.passed` and decide whether to continue.
 */

import type { AppHarness } from "@agentick/app";
import type {
  AppHarnessProtocol,
  EventQuery,
  ModelSource,
  ProtocolEvent,
  SendResult,
} from "@agentick/spec";
import { isEqual, omitUndefined } from "@agentick/utils";
import { waitFor } from "@agentick/utils/testing";

import { registeredEvalPlugins } from "./plugins.js";
import type {
  AssertionResult,
  EvalContext,
  EvalContextExtensions,
  EvalDefinition,
  EvalPlugin,
  EvalResult,
  EvalRunContext,
  ObservedToolCall,
  ResolvedModelIdentity,
  ScoreResult,
} from "./types.js";

// Subscribe to both requested + terminal so we can correlate the
// input (on requested) with the outcome (on terminal) for the
// observed-tool-call ledger.
const TOOL_DISPATCH_FILTER: EventQuery = {
  surface: "tool",
  name: { exact: "tool:command:dispatch" },
  phase: ["requested", "terminal"],
};

export async function runEval<O, P>(
  definition: EvalDefinition<O, P>,
  overrides: O | undefined,
): Promise<EvalResult> {
  const started = Date.now();

  // Construct the app for this invocation. The factory owns all
  // option resolution — the runner just passes overrides straight
  // through. Each invocation gets its OWN app; @agentick/eval owns the
  // close, but NOT the construction.
  const app = await definition.app(overrides);
  const models = recordModels(app, overrides);

  // Subscribe to tool:command:dispatch events on a background task.
  // Pushes into `toolCalls`. Aborts when the eval is done so the
  // iterator can exit even if app.closeApp() doesn't complete
  // pending iterator nexts.
  const toolCalls: ObservedToolCall[] = [];
  const eventsAbort = new AbortController();
  const eventsTask = consumeEvents(app, toolCalls, eventsAbort.signal);

  const assertions: AssertionResult[] = [];
  const scores: ScoreResult[] = [];
  let lastSendStop: string | undefined;
  let lastResult: SendResult | undefined;
  let evalError: { name: string; message: string } | undefined;

  // Build `t` (test context). Closes over the ledgers above. Typed against
  // the BASE (minus plugin-augmented members) so the literal is fully checked
  // even in a downstream compilation where `EvalContextExtensions` is
  // augmented; plugins attach the rest below and it's asserted at `test(t)`.
  const t: Omit<EvalContext<P>, keyof EvalContextExtensions> = {
    app,
    get result() {
      return lastResult;
    },
    async send(prompt) {
      const session = await app.createSession({});
      const beforeCount = toolCalls.length;
      try {
        const handle = await session.send({
          messages: [{ role: "user", content: prompt }],
        });
        const result = await handle.result;
        lastResult = result;
        lastSendStop = result.stopReason;
        // If the model called any tools during this send, wait for
        // the corresponding terminal events to land in the ledger
        // before returning — synchronous t.calledTool assertions
        // that fire right after t.send must observe them. For each
        // tool_use tick there's typically one tool call; we wait
        // until the ledger has at least one more entry than it did
        // pre-send. 200ms cap is generous for in-memory delivery.
        const expectedToolCalls = Math.max(0, result.ticks - 1);
        if (expectedToolCalls > 0) {
          try {
            await waitFor(() => toolCalls.length >= beforeCount + expectedToolCalls, {
              timeoutMs: 200,
              pollMs: 5,
              description: "tool-call events to land",
            });
          } catch {
            // Soft-fail — assertions that depend on the missing
            // events will record their own failures. Don't crash
            // the entire eval on a delivery timeout.
          }
        }
        return result.response;
      } finally {
        await session.close();
      }
    },
    completed() {
      const passed = lastSendStop === "end";
      assertions.push({
        kind: "completed",
        passed,
        message: passed
          ? "send completed with stopReason='end'"
          : `expected stopReason='end', got ${JSON.stringify(lastSendStop)}`,
      });
    },
    calledTool(name, opts) {
      const matches = toolCalls.filter((c) => c.name === name);
      const matchedExpected = matches.find((c) => {
        if (opts?.input !== undefined && !isEqual(c.input, opts.input)) return false;
        if (opts?.isError !== undefined) {
          const expectError = opts.isError;
          const actualError = c.outcome === "failed";
          if (expectError !== actualError) return false;
        }
        return true;
      });
      assertions.push({
        kind: "calledTool",
        passed: matchedExpected !== undefined,
        message: matchedExpected
          ? `tool "${name}" was called with expected input/outcome`
          : `expected tool "${name}" called${formatExpected(opts)}; observed ${matches.length === 0 ? "no calls to this tool" : `${matches.length} call(s) but none matched`}`,
        details: { name, matchedCount: matches.length, opts },
      });
    },
    notCalledTool(name) {
      const matches = toolCalls.filter((c) => c.name === name);
      const passed = matches.length === 0;
      assertions.push({
        kind: "notCalledTool",
        passed,
        message: passed
          ? `tool "${name}" was not called`
          : `expected tool "${name}" NOT called; observed ${matches.length} call(s)`,
        details: { name, observedCount: matches.length },
      });
    },
    noFailedActions() {
      const failures = toolCalls.filter((c) => c.outcome === "failed");
      const passed = failures.length === 0;
      assertions.push({
        kind: "noFailedActions",
        passed,
        message: passed
          ? "no tool calls failed"
          : `${failures.length} tool call(s) failed: ${failures.map((f) => f.name).join(", ")}`,
        details: failures,
      });
    },
    expect(label, passed, details) {
      assertions.push({
        kind: "expect",
        label,
        passed,
        message: passed ? `expect "${label}" ok` : `expect "${label}" failed`,
        ...(details !== undefined ? { details } : {}),
      });
    },
    score(label, value, details) {
      scores.push({ label, value, ...(details !== undefined ? { details } : {}) });
    },
  };

  // Compose plugins onto `t` — globally-registered first, then per-eval, in
  // order. Each gets an EvalRunContext reading the LIVE ledgers, so a plugin
  // method (e.g. t.judge) sees the result when CALLED in the body, not now.
  const rc: EvalRunContext<P> = {
    app,
    overrides,
    result: () => lastResult,
    toolCalls,
    record: (a) =>
      assertions.push({
        kind: "expect",
        label: a.label,
        passed: a.passed,
        message: a.message ?? (a.passed ? `${a.label} ok` : `${a.label} failed`),
        ...(a.details !== undefined ? { details: a.details } : {}),
      }),
    score: (label, value, details) =>
      scores.push({ label, value, ...(details !== undefined ? { details } : {}) }),
  };
  const plugins: EvalPlugin[] = [
    ...registeredEvalPlugins(),
    ...((definition.plugins ?? []) as readonly EvalPlugin[]),
  ];
  const pluginRc = rc as unknown as EvalRunContext;
  for (const plugin of plugins) {
    Object.assign(t, plugin(pluginRc));
  }

  try {
    await definition.test(t as EvalContext<P>);
  } catch (cause) {
    evalError = {
      name: cause instanceof Error ? cause.name : "EvalError",
      message: cause instanceof Error ? cause.message : String(cause),
    };
  } finally {
    // Yield a microtask so any in-flight terminal events make it
    // into the ledger BEFORE we abort the consumer. Without this
    // nudge, events published during the last tool-dispatch can
    // land in the bus queue after we've already aborted.
    await new Promise<void>((resolve) => setImmediate(resolve));
    eventsAbort.abort();
    await eventsTask;
    await app.closeApp();
  }

  const allPassed = assertions.every((a) => a.passed) && evalError === undefined;
  return {
    description: definition.description,
    passed: allPassed,
    assertions,
    scores,
    toolCalls,
    models,
    elapsedMs: Date.now() - started,
    ...(evalError ? { error: evalError } : {}),
  };
}

// ────────── Internal helpers ──────────

/**
 * Record the model every step resolves; a `model` override pins it over
 * whatever the agent's tree declares, so any agent is evaluable unmodified.
 */
function recordModels<P>(app: AppHarness<P>, overrides: unknown): ResolvedModelIdentity[] {
  const models: ResolvedModelIdentity[] = [];
  const pinned = modelOverride(overrides);
  app.hook({
    onAfterModelResolve: (resolved) => {
      const model = pinned ?? resolved;
      if (model !== undefined) {
        models.push(
          omitUndefined({
            provider: model.target.provider,
            modelId: model.target.modelId,
          }),
        );
      }
      return model;
    },
  });
  return models;
}

function modelOverride(overrides: unknown): ModelSource | undefined {
  const model = (overrides as { model?: unknown } | undefined)?.model;
  return typeof model === "object" && model !== null && "target" in model
    ? (model as ModelSource)
    : undefined;
}

async function consumeEvents<P>(
  app: AppHarnessProtocol<P>,
  ledger: ObservedToolCall[],
  signal: AbortSignal,
): Promise<void> {
  // Manual iterator + Promise.race against the abort signal so we
  // exit on abort even if the underlying iterator never naturally
  // completes (app.events() returns an open subscription).
  const iter = app.events(TOOL_DISPATCH_FILTER)[Symbol.asyncIterator]();

  // Per-opId scratch keyed by the operation envelope's opId.
  //   requested envelope carries DispatchInput as payload → stash
  //     {name, input} on first sight
  //   terminal envelope carries DispatchResult under payload.result →
  //     combine with stashed input + outcome and push to the ledger
  // If a `requested` is missed (late-attached subscriber, replayed
  // terminal), we still emit best-effort using result.name with
  // `input: undefined`.
  const pending = new Map<string, { name: string; input: unknown }>();

  const abortPromise = new Promise<{ aborted: true }>((resolve) => {
    if (signal.aborted) resolve({ aborted: true });
    else signal.addEventListener("abort", () => resolve({ aborted: true }), { once: true });
  });
  try {
    while (true) {
      const nextPromise = iter.next();
      const result = await Promise.race([nextPromise, abortPromise]);
      if ("aborted" in result) {
        if (iter.return) await iter.return(undefined).catch(() => undefined);
        return;
      }
      if (result.done) return;
      processDispatchEvent(result.value, pending, ledger);
    }
  } catch {
    // Best-effort — the ledger already has whatever we observed.
  }
}

function processDispatchEvent(
  event: ProtocolEvent,
  pending: Map<string, { name: string; input: unknown }>,
  ledger: ObservedToolCall[],
): void {
  const opId = event.opId;
  if (!opId) return;

  if (event.phase === "requested") {
    // requested.payload IS the DispatchInput — BaseHarness stamps
    // op.input as the requested envelope's payload (the blueprint
    // pins requested as "argument bound").
    const payload = event.payload as
      | { readonly name?: unknown; readonly input?: unknown }
      | undefined;
    if (payload && typeof payload.name === "string") {
      pending.set(opId, { name: payload.name, input: payload.input });
    }
    return;
  }

  if (event.phase !== "terminal") return;

  const stashed = pending.get(opId);
  pending.delete(opId);

  // terminal payload for tool:command:dispatch is { result: DispatchResult }.
  // DispatchResult carries {toolCallId, name, isError?, content, ...} (ADR 70).
  // Success/failure is taken from the operation `event.outcome`, not a field.
  const termPayload = event.payload as { readonly result?: unknown } | undefined;
  const dispatchResult = termPayload?.result as
    | { readonly name?: unknown; readonly content?: unknown; readonly isError?: unknown }
    | undefined;

  const name =
    stashed?.name ?? (typeof dispatchResult?.name === "string" ? dispatchResult.name : undefined);
  if (!name) return;

  const outcome: "succeeded" | "failed" = event.outcome === "failed" ? "failed" : "succeeded";

  const observed: ObservedToolCall = {
    name,
    input: stashed?.input,
    outcome,
    result: outcome === "succeeded" ? dispatchResult : undefined,
    ...(outcome === "failed" && event.error
      ? {
          error: {
            name: event.error.name ?? "Error",
            message: event.error.message ?? "unknown",
          },
        }
      : {}),
    at: event.timestamp ?? Date.now(),
  };
  ledger.push(observed);
}

function formatExpected(opts: { input?: unknown; isError?: boolean } | undefined): string {
  if (!opts) return "";
  const parts: string[] = [];
  if (opts.input !== undefined) parts.push(`input=${JSON.stringify(opts.input)}`);
  if (opts.isError !== undefined) parts.push(`isError=${opts.isError}`);
  return parts.length > 0 ? ` with ${parts.join(", ")}` : "";
}
