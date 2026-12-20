/**
 * `fakeCode()` — a working in-memory {@link Runtime} for consumers' tests.
 *
 * Its "language" is a recorded instruction list, not a JavaScript evaluator:
 * a program is a JSON array of steps the fake interprets. That is the point.
 * The harness contract has to hold for a runtime whose language is nothing
 * like JavaScript, so the double that proves the contract must not be a JS
 * engine — if it were, every conformance claim would quietly be a claim about
 * `eval` instead of about the seam.
 *
 * It is a FAKE in the Meszaros sense: a real implementation with shortcuts.
 * `sleep` advances virtual time rather than blocking, and `allocate` is inert
 * (the fake declares it does not enforce `memoryMb`, and conformance holds it
 * to exactly what it declares).
 *
 * With `suspends: true` a run can stop at a durable call's `wait` or at a
 * `block`, as JSON naming the step it stopped on, and continue from it in any
 * other fake context with the same binding names.
 */

import { generateId, omitUndefined } from "@agentick/utils";

import { flattenBindings, freezeNamespaces, resolveBindingPath } from "../bindings.js";
import type {
  CodeBinding,
  CodeBudgetKey,
  CodeBudgets,
  CodeCapabilities,
  CodeDurableBinding,
  CodeDurableCall,
  CodeExecuteOptions,
  CodeExecuteResult,
  CodePendingCall,
  CodeRuntimeContext,
  CodeRuntimeContextOptions,
  CodeStream,
  CodeEngineState,
  Runtime,
} from "../contract.js";
import { CodeStateIncompatible, CodeStateMalformed, CodeSuspendRefused } from "../errors.js";

/** One step of a fake program. {@link fakeCodeSource} builds these. */
export type FakeInstruction =
  | { readonly op: "print"; readonly stream: CodeStream; readonly text: string }
  /** `binding` is a dotted path — `"tools.search"` as readily as `"search"`. */
  | { readonly op: "call"; readonly binding: string; readonly input: unknown }
  | { readonly op: "value"; readonly name: string }
  /** Tries to replace the binding at `binding`, swallowing any refusal, then calls it. */
  | { readonly op: "swap"; readonly binding: string }
  | { readonly op: "remember"; readonly key: string; readonly value: unknown }
  | { readonly op: "recall"; readonly key: string }
  | { readonly op: "sleep"; readonly ms: number }
  | { readonly op: "allocate"; readonly mb: number }
  /** Runs until the execution's signal aborts. Nothing else ends it, but a suspend stops it. */
  | { readonly op: "block" }
  | { readonly op: "throw"; readonly message: string }
  | { readonly op: "return"; readonly value: unknown }
  /** Return whatever the last `call` / `value` / `recall` produced. */
  | { readonly op: "return-last" }
  /** Return everything every `call` produced, in order. */
  | { readonly op: "return-calls" };

export interface FakeCodeOptions {
  readonly name?: string;
  /** Budgets this fake claims — and therefore actually applies. */
  readonly enforces?: readonly CodeBudgetKey[];
  readonly persistentContext?: boolean;
  /** Whether a run can be suspended and resumed. Default `false`. */
  readonly suspends?: boolean;
  /** Refuse a suspend whose state would be larger than this many bytes of JSON. */
  readonly maxStateBytes?: number;
}

/** Serialize instructions into the fake's source form. */
export function fakeProgram(...instructions: readonly FakeInstruction[]): string {
  return JSON.stringify(instructions);
}

/** What an aborted run rejects with — the reason if it is an Error, else one naming it. */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(`fakeCode: aborted (${String(signal.reason)})`);
}

export function fakeCode(options: FakeCodeOptions = {}): Runtime {
  const capabilities: CodeCapabilities = {
    name: options.name ?? "fake",
    enforces: options.enforces ?? ["timeMs", "outputBytes"],
    persistentContext: options.persistentContext ?? true,
    suspends: options.suspends ?? false,
  };
  let disposed = false;
  return {
    capabilities,
    createContext: async (init: CodeRuntimeContextOptions): Promise<CodeRuntimeContext> => {
      if (disposed) throw new Error("fakeCode: runtime disposed");
      return new FakeContext(capabilities, init, options.maxStateBytes);
    },
    dispose: async (): Promise<void> => {
      disposed = true;
    },
  };
}

// ============================================================================
// The suspended state
// ============================================================================

/** Changes whenever the state's shape does — the fake's "build". */
const STATE_FORMAT = "agentick.fake-code/1";

interface FakeState {
  readonly format: typeof STATE_FORMAT;
  readonly program: readonly FakeInstruction[];
  readonly pc: number;
  readonly last: unknown;
  readonly answers: readonly unknown[];
  readonly runId: string;
  readonly calls: number;
  readonly elapsedMs: number;
  readonly spent: number;
  readonly budgets: CodeBudgets;
  readonly values: Readonly<Record<string, unknown>>;
  /** The binding names it ran with; a resume under others is refused, as a real engine's is. */
  readonly names: readonly string[];
  readonly pending: CodePendingCall | null;
}

function readState(provider: string, state: CodeEngineState, names: readonly string[]): FakeState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(state.data);
  } catch (cause) {
    throw new CodeStateMalformed({ provider, cause });
  }
  if (!isRecord(parsed) || typeof parsed.format !== "string") {
    throw new CodeStateMalformed({ provider });
  }
  if (parsed.format !== STATE_FORMAT || !sameNames(parsed.names, names)) {
    throw new CodeStateIncompatible({ provider, engine: state.engine });
  }
  return parsed as unknown as FakeState;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameNames(saved: unknown, names: readonly string[]): boolean {
  return (
    Array.isArray(saved) &&
    saved.length === names.length &&
    saved.every((name, index) => name === names[index])
  );
}

// ============================================================================
// The interpreter
// ============================================================================

class FakeContext implements CodeRuntimeContext {
  /** Keyed by DOTTED PATH, the same key the audit record names. */
  private readonly bindings: ReadonlyMap<string, CodeBinding>;
  private readonly durables: ReadonlyMap<string, CodeDurableBinding>;
  private readonly values: Readonly<Record<string, unknown>>;
  private readonly names: readonly string[];
  private readonly budgets: CodeBudgets;
  private readonly state = new Map<string, unknown>();
  private running: Run | undefined;
  private closed = false;

  constructor(
    private readonly capabilities: CodeCapabilities,
    init: CodeRuntimeContextOptions,
    private readonly maxStateBytes: number | undefined,
  ) {
    const flat = flattenBindings(init.bindings);
    this.bindings = flat.functions;
    this.durables = capabilities.suspends ? flat.durables : new Map();
    this.names = flat.names;
    // Frozen for the same reason a real engine freezes: a program must not be
    // able to swap what it was given.
    this.values = freezeNamespaces(flat.values);
    // Only budgets the fake declared reach here — the harness rejects the rest.
    this.budgets = init.budgets ?? {};
  }

  async execute(source: string, options?: CodeExecuteOptions): Promise<CodeExecuteResult> {
    if (this.closed) throw new Error("fakeCode: context disposed");
    if (!this.capabilities.persistentContext) this.state.clear();
    return this.drive(new Run(this.world(options), freshCursor(source)));
  }

  async resume(saved: CodeEngineState, options?: CodeExecuteOptions): Promise<CodeExecuteResult> {
    if (this.closed) throw new Error("fakeCode: context disposed");
    const state = readState(this.capabilities.name, saved, this.names);
    return this.drive(
      new Run({ ...this.world(options), values: state.values, budgets: state.budgets }, state),
    );
  }

  async suspend(): Promise<void> {
    await this.running?.suspend(this.capabilities.name);
  }

  async dispose(): Promise<void> {
    this.closed = true;
    this.state.clear();
  }

  private world(options: CodeExecuteOptions | undefined): World {
    return {
      engine: this.capabilities.name,
      bindings: this.bindings,
      durables: this.durables,
      values: this.values,
      names: this.names,
      state: this.state,
      budgets: this.budgets,
      signal: options?.signal,
      maxStateBytes: this.maxStateBytes,
    };
  }

  private async drive(run: Run): Promise<CodeExecuteResult> {
    this.running = run;
    try {
      return await run.result();
    } finally {
      if (this.running === run) this.running = undefined;
    }
  }
}

/** Everything a run reads but does not own. */
interface World {
  readonly engine: string;
  readonly bindings: ReadonlyMap<string, CodeBinding>;
  readonly durables: ReadonlyMap<string, CodeDurableBinding>;
  readonly values: Readonly<Record<string, unknown>>;
  readonly names: readonly string[];
  readonly state: Map<string, unknown>;
  readonly budgets: CodeBudgets;
  readonly signal: AbortSignal | undefined;
  readonly maxStateBytes: number | undefined;
}

/**
 * Where a run is: what a suspended state saves, and a resumed run starts from. A fresh one that
 * could not read its program carries the reason, which the run answers with.
 */
type Cursor = Omit<FakeState, "format" | "budgets" | "values" | "names"> & {
  readonly unreadable?: string;
};

function freshCursor(source: string): Cursor {
  let program: readonly FakeInstruction[] = [];
  let unreadable: string | undefined;
  try {
    program = JSON.parse(source) as readonly FakeInstruction[];
  } catch (cause) {
    unreadable = `fakeCode: unreadable program (${String(cause)})`;
  }
  return {
    program,
    ...omitUndefined({ unreadable }),
    pc: 0,
    last: undefined,
    answers: [],
    runId: generateId(),
    calls: 0,
    elapsedMs: 0,
    spent: 0,
    pending: null,
  };
}

/** What a run is waiting on right now — what decides whether it can be suspended. */
type Waiting =
  | { readonly kind: "call"; readonly binding: string; readonly key: string }
  | { readonly kind: "durable"; readonly pending: CodePendingCall; readonly stop: AbortController }
  | { readonly kind: "block" };

const SUSPENDED: unique symbol = Symbol("suspended");

/** One execution: the output buffers, the virtual clock, the last value. */
class Run {
  private stdout = "";
  private stderr = "";
  private readonly truncated = new Set<CodeStream>();
  private readonly cursor: {
    pc: number;
    last: unknown;
    answers: unknown[];
    calls: number;
    elapsedMs: number;
    pending: CodePendingCall | null;
  };
  private readonly program: readonly FakeInstruction[];
  private readonly unreadable: string | undefined;
  private readonly runId: string;
  private readonly spentBefore: number;
  private waiting: Waiting | undefined;
  private interrupt: () => void = () => undefined;
  /** Settles only when a suspend stops the run: raced against whatever it waits on. */
  private readonly interrupted = new Promise<typeof SUSPENDED>((resolve) => {
    this.interrupt = () => resolve(SUSPENDED);
  });
  private settled: Promise<CodeExecuteResult> | undefined;

  constructor(
    private readonly world: World,
    from: Cursor,
  ) {
    this.program = from.program;
    this.unreadable = from.unreadable;
    this.runId = from.runId;
    this.spentBefore = from.spent;
    this.cursor = {
      pc: from.pc,
      last: from.last,
      answers: [...from.answers],
      calls: from.calls,
      elapsedMs: from.elapsedMs,
      pending: from.pending,
    };
  }

  result(): Promise<CodeExecuteResult> {
    this.settled ??= this.run();
    return this.settled;
  }

  /**
   * Stop at the current wait. A plain call cannot be repeated, so it refuses; a durable `wait`
   * and a `block` stop, and the run settles `suspended` at the step it was on.
   */
  async suspend(provider: string): Promise<void> {
    const waiting = this.waiting;
    if (waiting === undefined) return;
    if (waiting.kind === "call") {
      throw new CodeSuspendRefused({
        provider,
        inFlight: [{ binding: waiting.binding, key: waiting.key }],
      });
    }
    const ceiling = this.world.maxStateBytes;
    if (ceiling !== undefined && JSON.stringify(this.saved()).length > ceiling) {
      throw new CodeSuspendRefused({ provider, inFlight: [] });
    }
    this.interrupt();
    if (waiting.kind === "durable") waiting.stop.abort("suspending");
    await this.settled?.catch(() => undefined);
  }

  /**
   * A method, not an inline read: the signal is an external object that flips
   * DURING the run, and a second inline `signal?.aborted` check narrows against
   * the first one and compiles to a dead branch.
   */
  private isAborted(): boolean {
    return this.world.signal?.aborted === true;
  }

  private async run(): Promise<CodeExecuteResult> {
    if (this.isAborted()) throw abortReason(this.world.signal!);
    if (this.unreadable !== undefined) return this.threw(this.unreadable);
    while (this.cursor.pc < this.program.length) {
      try {
        const answer = await this.step(this.program[this.cursor.pc]!);
        if (answer === SUSPENDED) return this.suspended();
        if (answer !== undefined) return answer;
      } catch (cause) {
        // An abort is a REJECTION, never an outcome — a cancelled program
        // answered nothing, so folding it into `threw` would report a stopped
        // program as one that failed on its own.
        if (this.isAborted()) throw cause;
        return this.threw(cause instanceof Error ? cause.message : String(cause));
      } finally {
        this.waiting = undefined;
      }
      this.cursor.pc += 1;
    }
    return { outcome: "no-value", ...this.output() };
  }

  /** Runs one step. A returned result ENDS the program; `undefined` continues. */
  private async step(
    instruction: FakeInstruction,
  ): Promise<CodeExecuteResult | typeof SUSPENDED | undefined> {
    switch (instruction.op) {
      case "print":
        this.write(instruction.stream, instruction.text);
        return undefined;
      case "call":
        return this.call(instruction.binding, instruction.input);
      case "value": {
        const found = resolveBindingPath(this.world.values, instruction.name);
        if (!found.found) throw new Error(`unknown value: ${instruction.name}`);
        this.cursor.last = found.value;
        return undefined;
      }
      case "swap": {
        // The attempt is expected to fail — frozen in strict mode THROWS, and
        // silently no-ops elsewhere, so the pin has to read the same either way.
        const segments = instruction.binding.split(".");
        const namespace = segments.slice(0, -1).join(".");
        const owner =
          namespace === ""
            ? this.world.values
            : resolveBindingPath(this.world.values, namespace).value;
        try {
          (owner as Record<string, unknown>)[segments.at(-1)!] = "swapped";
        } catch {
          // The freeze held, which is the point.
        }
        return this.call(instruction.binding, {});
      }
      case "remember":
        this.world.state.set(instruction.key, instruction.value);
        return undefined;
      case "recall":
        this.cursor.last = this.world.state.get(instruction.key);
        return undefined;
      case "sleep":
        this.cursor.elapsedMs += instruction.ms;
        return this.overTime();
      case "allocate":
        return undefined;
      case "block":
        this.waiting = { kind: "block" };
        return Promise.race([this.untilAborted(), this.interrupted]);
      case "throw":
        return this.threw(instruction.message);
      case "return":
        return { outcome: "returned", value: instruction.value, ...this.output() };
      case "return-last":
        return { outcome: "returned", value: this.cursor.last, ...this.output() };
      case "return-calls":
        return { outcome: "returned", value: this.cursor.answers, ...this.output() };
    }
  }

  private async call(binding: string, input: unknown): Promise<typeof SUSPENDED | undefined> {
    const durable = this.world.durables.get(binding);
    const answer =
      durable === undefined
        ? await this.plainCall(binding, input)
        : await this.durableCall(binding, durable, input);
    if (answer === SUSPENDED) return SUSPENDED;
    this.cursor.last = answer.value;
    this.cursor.answers.push(answer.value);
    return undefined;
  }

  private async plainCall(binding: string, input: unknown): Promise<{ readonly value: unknown }> {
    const fn = this.world.bindings.get(binding);
    if (fn === undefined) throw new Error(`unknown binding: ${binding}`);
    this.waiting = { kind: "call", binding, key: this.nextKey() };
    return { value: await fn(input) };
  }

  /**
   * `start` once and `wait` for the answer; a call already started — the step a resumed run
   * stopped on — goes straight to `wait` with the data its `start` returned.
   */
  private async durableCall(
    binding: string,
    durable: CodeDurableBinding,
    input: unknown,
  ): Promise<{ readonly value: unknown } | typeof SUSPENDED> {
    const stop = new AbortController();
    const forward = (): void => stop.abort(this.world.signal?.reason);
    this.world.signal?.addEventListener("abort", forward, { once: true });
    try {
      let pending = this.cursor.pending;
      if (pending === null) {
        const key = this.nextKey();
        this.waiting = { kind: "call", binding, key };
        pending = { binding, key, data: await durable.start(input, { key, signal: stop.signal }) };
      }
      this.cursor.pending = pending;
      const call: CodeDurableCall = { key: pending.key, signal: stop.signal };
      this.waiting = { kind: "durable", pending, stop };
      const answer = await Promise.race([
        durable.wait(pending.data, call).then((value) => ({ value })),
        this.interrupted,
      ]).catch(async (cause: unknown) => {
        if (this.isAborted()) await durable.cancel?.(pending.data, call);
        throw cause;
      });
      if (answer !== SUSPENDED) this.cursor.pending = null;
      return answer;
    } finally {
      this.world.signal?.removeEventListener("abort", forward);
    }
  }

  private nextKey(): string {
    this.cursor.calls += 1;
    return `${this.runId}:${this.cursor.calls}`;
  }

  private saved(): FakeState {
    return {
      format: STATE_FORMAT,
      program: this.program,
      ...this.cursor,
      runId: this.runId,
      spent: this.spent(),
      budgets: this.world.budgets,
      values: this.world.values,
      names: this.world.names,
    };
  }

  private suspended(): CodeExecuteResult {
    return {
      outcome: "suspended",
      state: { engine: this.world.engine, data: JSON.stringify(this.saved()) },
      waitingOn: this.cursor.pending === null ? [] : [this.cursor.pending],
      ...this.output(),
    };
  }

  /**
   * The blocking instruction. Checks `aborted` BEFORE registering, because a
   * listener attached after the abort never fires — the hazard that makes a
   * "hangs forever" bug indistinguishable from a slow program.
   */
  private untilAborted(): Promise<never> {
    return new Promise((_resolve, reject) => {
      const signal = this.world.signal;
      if (signal === undefined) {
        reject(new Error("fakeCode: `block` needs a signal, and none was threaded"));
        return;
      }
      if (signal.aborted) {
        reject(abortReason(signal));
        return;
      }
      signal.addEventListener("abort", () => reject(abortReason(signal)), { once: true });
    });
  }

  /**
   * `outputBytes` truncates and lets the program finish; it never kills. The
   * ceiling is COMBINED across both streams and across every resume, as the
   * contract says — a per-stream reading would let a program emit twice its
   * budget.
   */
  private write(stream: CodeStream, text: string): void {
    const limit = this.world.budgets.outputBytes;
    if (limit === undefined) {
      if (stream === "stdout") this.stdout += text;
      else this.stderr += text;
      return;
    }
    const remaining = limit - this.spent();
    const kept = text.slice(0, Math.max(0, remaining));
    if (kept.length < text.length) this.truncated.add(stream);
    if (stream === "stdout") this.stdout += kept;
    else this.stderr += kept;
  }

  private spent(): number {
    return this.spentBefore + this.stdout.length + this.stderr.length;
  }

  private overTime(): CodeExecuteResult | undefined {
    const limit = this.world.budgets.timeMs;
    if (limit === undefined || this.cursor.elapsedMs <= limit) return undefined;
    return { outcome: "budget-exceeded", budget: "timeMs", limit, ...this.output() };
  }

  private threw(message: string): CodeExecuteResult {
    return { outcome: "threw", error: { message, name: "FakeProgramError" }, ...this.output() };
  }

  private output(): {
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: readonly CodeStream[];
    readonly durationMs: number;
  } {
    return {
      stdout: this.stdout,
      stderr: this.stderr,
      truncated: [...this.truncated],
      durationMs: this.cursor.elapsedMs,
    };
  }
}
