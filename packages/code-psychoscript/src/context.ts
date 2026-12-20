/**
 * One code context: a binding plan, its budgets, and the run in flight.
 *
 * Every execution is a fresh psychoscript run in a fresh `Runtime`, because limits and host
 * globals are a runtime's options and each run reports into its own narration. The run sees
 * nothing of an earlier one (`persistentContext: false`); psychoscript hands its untouched
 * built-ins from run to run, so the fresh runtime costs little.
 *
 * A run in flight can be suspended to psychoscript's snapshot and resumed from it, here or in
 * another process, against a context with the same top-level binding names.
 */

import { Host, Runtime, SnapshotError, fromBytes, toBytes, type Json } from "psychoscript";
import {
  CodeStateIncompatible,
  CodeStateMalformed,
  CodeSuspendRefused,
  type CodeBudgets,
  type CodeDurableBinding,
  type CodeDurableCall,
  type CodeExecuteOptions,
  type CodeExecuteResult,
  type CodeRuntimeContext,
  type CodeRuntimeContextOptions,
  type CodeEngineState,
} from "@agentick/code";
import { omitUndefined } from "@agentick/utils";

import type { PsychoscriptConfig } from "./capabilities.js";
import {
  freshLedger,
  isJson,
  readLedger,
  waitingOn,
  withPending,
  withoutPending,
  type Ledger,
} from "./ledger.js";
import { BindingPlan, type RunHost } from "./lower.js";
import { Narration } from "./narration.js";
import { programLines, programText, thrownFrom, unboxed } from "./program.js";

const TIMEOUT = "TimeoutExceeded";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * One part of a run — from its start, or from a resume, to its end or its next suspend. The
 * ledger and the narration appear when psychoscript asks for the run's globals.
 */
class Part {
  readonly startedAt = Date.now();
  ledger: Ledger | undefined;
  narration: Narration | undefined;
  private run: Runtime.Run | undefined;

  constructor(readonly budgets: CodeBudgets) {}

  /** psychoscript's run: fresh, or resumed with the ledger its state kept. */
  adopt(run: Runtime.Run): void {
    this.run = run;
    const ledger = run.metadata === null ? freshLedger(this.budgets) : readLedger(run.metadata);
    this.record(ledger);
    this.narration = new Narration({ limit: ledger.budgets.outputBytes, spent: ledger.spent });
  }

  record(ledger: Ledger): void {
    this.ledger = ledger;
    if (this.run !== undefined) this.run.metadata = ledger;
  }

  output() {
    return {
      ...(this.narration?.output() ?? { stdout: "", stderr: "", truncated: [] }),
      durationMs: Date.now() - this.startedAt,
    };
  }
}

interface InFlight {
  readonly program: Runtime.Program;
  readonly settled: Promise<unknown>;
}

export class PsychoscriptContext implements CodeRuntimeContext {
  private readonly plan: BindingPlan;
  private readonly budgets: CodeBudgets;
  private readonly typescript: boolean;
  private readonly maxStateBytes: number | undefined;
  private readonly checker: Runtime.Runtime;
  private inFlight: InFlight | undefined;
  private disposed = false;

  constructor(
    private readonly engine: string,
    config: PsychoscriptConfig,
    options: CodeRuntimeContextOptions,
  ) {
    this.plan = BindingPlan.of(options.bindings);
    this.budgets = options.budgets ?? {};
    this.typescript = config.language === "typescript";
    this.maxStateBytes = config.maxStateBytes;
    this.checker = Runtime.make({ typescript: this.typescript });
  }

  async execute(source: string, options?: CodeExecuteOptions): Promise<CodeExecuteResult> {
    this.assertOpen(options?.signal);
    const part = new Part(this.budgets);
    const parsed = this.checker.compile(source);
    if (!parsed.ok) {
      return { outcome: "threw", error: thrownFrom(parsed.error.message), ...part.output() };
    }
    const runtime = this.runtimeFor(part, this.budgets);
    const program = runtime.program(programText(source, this.plan.frame), {
      bindings: this.plan.data,
    });
    return this.drive(program, part, options);
  }

  async resume(state: CodeEngineState, options?: CodeExecuteOptions): Promise<CodeExecuteResult> {
    this.assertOpen(options?.signal);
    const bytes = this.readable(state);
    const part = new Part(this.budgets);
    // The state carries its own limits; psychoscript resumes under those, whatever these say.
    return this.drive(this.runtimeFor(part, {}).resume(bytes), part, options);
  }

  async suspend(): Promise<void> {
    const running = this.inFlight;
    if (running === undefined) return;
    try {
      await running.program.suspend(omitUndefined({ maxBytes: this.maxStateBytes }));
    } catch (cause) {
      if (!(cause instanceof Runtime.SuspendError)) throw cause;
      throw new CodeSuspendRefused({
        provider: this.engine,
        inFlight: cause.running.map((call) => ({ binding: call.path, key: call.key })),
        cause,
      });
    }
    await running.settled.catch(() => undefined);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }

  private assertOpen(signal: AbortSignal | undefined): void {
    if (this.disposed) throw new Error(`${this.engine}: the context is disposed`);
    if (signal?.aborted === true) throw abortReason(signal);
  }

  private runtimeFor(part: Part, budgets: CodeBudgets): Runtime.Runtime {
    return Runtime.make({
      typescript: this.typescript,
      limits: omitUndefined({ timeoutMs: budgets.timeMs }),
      globals: (run) => {
        part.adopt(run);
        return this.plan.globals(this.hostFor(part));
      },
    });
  }

  private async drive(
    program: Runtime.Program,
    part: Part,
    options: CodeExecuteOptions | undefined,
  ): Promise<CodeExecuteResult> {
    const settled = program.run(omitUndefined({ signal: options?.signal }));
    this.inFlight = { program, settled };
    let outcome: Runtime.Outcome;
    try {
      outcome = await settled;
    } catch (cause) {
      if (cause instanceof SnapshotError) {
        throw new CodeStateIncompatible({ provider: this.engine, engine: this.engine, cause });
      }
      throw cause;
    } finally {
      this.inFlight = undefined;
    }
    return this.settle(outcome, part);
  }

  private settle(outcome: Runtime.Outcome, part: Part): CodeExecuteResult {
    if (outcome.ok === "suspended") {
      return {
        outcome: "suspended",
        state: { engine: this.engine, data: decoder.decode(toBytes(outcome.state)) },
        waitingOn: waitingOn(readLedger(outcome.state.header.metadata)),
        ...part.output(),
      };
    }
    if (outcome.ok) {
      const answer = unboxed(outcome.value);
      return answer.answered
        ? { outcome: "returned", value: answer.value, ...part.output() }
        : { outcome: "no-value", ...part.output() };
    }
    const timeMs = part.ledger?.budgets.timeMs ?? null;
    if (outcome.error.kind === TIMEOUT && timeMs !== null) {
      return { outcome: "budget-exceeded", budget: "timeMs", limit: timeMs, ...part.output() };
    }
    return {
      outcome: "threw",
      error: thrownFrom(programLines(outcome.error.message)),
      ...part.output(),
    };
  }

  /**
   * Bytes psychoscript may try to resume. Anything that is not even a snapshot's outline is
   * malformed; a well-formed one from another build, or with other host globals, is refused
   * later by psychoscript itself, as incompatible.
   */
  private readable(state: CodeEngineState): Uint8Array {
    const bytes = encoder.encode(state.data);
    let snapshot: unknown;
    try {
      snapshot = fromBytes(bytes);
    } catch (cause) {
      throw new CodeStateMalformed({ provider: this.engine, cause });
    }
    if (!hasSnapshotOutline(snapshot)) throw new CodeStateMalformed({ provider: this.engine });
    return bytes;
  }

  private hostFor(part: Part): RunHost {
    return {
      callable: (path) => {
        const durable = this.plan.flat.durables.get(path);
        if (durable !== undefined) return this.durableCall(path, durable, part);
        const binding = this.plan.flat.functions.get(path);
        if (binding === undefined) throw new Error(`psychoscript: no binding at ${path}`);
        return Host.fn(([input]) => binding(input), { type: "async" });
      },
      write: Host.fn(([stream, text]) => {
        const narration = part.narration!;
        narration.write(stream === "stderr" ? "stderr" : "stdout", String(text));
        part.record({ ...part.ledger!, spent: narration.spent });
      }),
    };
  }

  /**
   * A durable binding as psychoscript's own durable function. The ledger tracks the call from
   * `start` until `wait` answers, so a suspended state can say what it is waiting on.
   */
  private durableCall(path: string, binding: CodeDurableBinding, part: Part): Host.DurableFn {
    const phase = (call: Host.Call): CodeDurableCall => ({ key: call.key, signal: call.signal });
    const settle = (key: string): void => part.record(withoutPending(part.ledger!, key));
    return Host.durableFn({
      start: async ([input], call): Promise<Json> => {
        const data = await binding.start(input, phase(call));
        if (!isJson(data))
          throw new TypeError(`${path}: start must return JSON, which a suspended state can keep`);
        part.record(withPending(part.ledger!, call.key, path, data));
        return data;
      },
      wait: async (data, call) => {
        try {
          return await binding.wait(data, phase(call));
        } finally {
          if (!call.suspending()) settle(call.key);
        }
      },
      cancel: async (data, call) => {
        settle(call.key);
        await binding.cancel?.(data, phase(call));
      },
    });
  }
}

function hasSnapshotOutline(snapshot: unknown): boolean {
  if (typeof snapshot !== "object" || snapshot === null) return false;
  if (!("format" in snapshot) || typeof snapshot.format !== "number") return false;
  return "header" in snapshot && typeof snapshot.header === "object" && snapshot.header !== null;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(`code-psychoscript: aborted (${String(signal.reason)})`);
}
