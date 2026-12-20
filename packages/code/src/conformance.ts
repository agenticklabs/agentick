/**
 * `runCodeConformance` — certifies any {@link Runtime}, in any language.
 *
 * A suite that must not name a language cannot author source code, so the
 * PROBE supplies the vocabulary: the provider hands over a small set of
 * program builders ("source that returns this value", "source that calls this
 * binding") and the suite drives the contract through them. That inversion is
 * what makes one suite cover a subprocess JavaScript runtime and a Python
 * runtime without a branch.
 *
 * The capability claims are held to account rather than trusted. A provider
 * declaring `enforces: ["timeMs"]` MUST supply a program that overruns it and
 * MUST report `budget-exceeded`; a provider declaring `persistentContext` MUST
 * carry state between executions on one context. A capability nobody can
 * exercise is a capability nobody should believe.
 *
 * The suite drives a real {@link CodeHarness} over the provider, not the
 * provider alone: the guard seam, the journal record and the operation
 * envelope are part of the contract a consumer depends on.
 */

import { describe, expect, it } from "vitest";
import { Chunk, Effect, Stream } from "effect";
import { omitUndefined } from "@agentick/utils";
import type { MemoryJournal } from "@agentick/runtime";
import type { ProtocolEvent } from "@agentick/spec";

import { durableBinding } from "./bindings.js";
import type {
  CodeBindings,
  CodeBudgetKey,
  CodeDurableBinding,
  CodeExecuteInput,
  CodeExecuteResult,
  CodeStateStore,
  CodeStream,
  CodeSuspended,
  CodeSuspendedState,
  Runtime,
} from "./contract.js";
import { fakeCodeHarness, type FakeCodeHarnessBundle } from "./testing/fake-code-harness.js";
import { fakeStateStore } from "./testing/fake-state-store.js";

// ============================================================================
// Probe contract
// ============================================================================

/**
 * Programs in the provider's own language. Each builder returns source; the
 * suite never inspects it.
 */
export interface CodeSourceVocabulary {
  /** Completes and returns `value`. */
  returns(value: unknown): string;
  /** Completes without returning anything. */
  noValue(): string;
  /** Raises with `message`. */
  throws(message: string): string;
  /**
   * Calls binding `name` with `input` and returns its answer. `name` may be a
   * DOTTED PATH (`"tools.search"`), because bindings are a context tree and a
   * nested one is reached through its namespace.
   */
  callsBinding(name: string, input: unknown): string;
  /** Returns the value binding `name`, which may be a dotted path. */
  readsValue(name: string): string;
  /**
   * Tries to REPLACE the binding at `name`, ignoring whatever the attempt
   * raises, then calls it and returns its answer. A namespace is frozen, so the
   * original must answer.
   *
   * The attempt's own failure is swallowed on purpose: an engine that refuses
   * loudly and one that refuses silently are both conformant, and a pin that
   * could tell them apart would be testing the engine's strictness rather than
   * the guarantee.
   */
  swapsBinding(name: string): string;
  /** Writes `text` to `stream` and returns `done`. */
  writes(stream: CodeStream, text: string): string;
  /**
   * Calls binding `started`, then runs until the execution's signal aborts, and
   * nothing else ends it; a program that outlives its abort calls `sentinel`.
   * REQUIRED — honoring abort is not a declared capability but a floor: a
   * runtime that cannot stop a program cannot enforce `timeMs` either.
   */
  blocks(): string;
  /**
   * Overruns `budget`, given the limit the suite will set. REQUIRED for every
   * budget the provider declares in `capabilities.enforces`.
   */
  exceeds?(budget: CodeBudgetKey, limit: number): string;
  /** Stores `value` under `key` in context state. Required iff `persistentContext`. */
  remembers?(key: string, value: unknown): string;
  /** Returns what `remembers` stored. Required iff `persistentContext`. */
  recalls?(key: string): string;
  /**
   * Calls each binding in `names`, in order, with `input`, and returns their answers as a list.
   * Required iff `suspends`.
   */
  callsInOrder?(names: readonly string[], input: unknown): string;
  /** Calls binding `name`, then returns the value binding `value`. Required iff `suspends`. */
  callsThenReads?(name: string, value: string): string;
  /**
   * Calls binding `name`, then overruns `timeMs` given `limit`. Required iff `suspends` and
   * `timeMs` is enforced.
   */
  callsThenExceeds?(name: string, limit: number): string;
}

export interface CodeConformanceProbe {
  /** Names this provider in the suite output. */
  readonly label: string;
  /** A FRESH runtime per call — the suite closes each harness it opens. */
  makeRuntime(): Runtime | Promise<Runtime>;
  /**
   * A FRESH runtime refusing to save a state larger than `maxBytes`, for an engine whose
   * configuration can cap one. Without it, the ceiling case reports as skipped.
   */
  makeRuntimeWithStateCeiling?(maxBytes: number): Runtime | Promise<Runtime>;
  readonly source: CodeSourceVocabulary;
}

// ============================================================================
// Suite
// ============================================================================

export function runCodeConformance(probe: CodeConformanceProbe): void {
  const { source } = probe;

  describe(`Runtime conformance — ${probe.label}`, () => {
    async function open(): Promise<FakeCodeHarnessBundle> {
      return fakeCodeHarness({ runtime: await probe.makeRuntime() });
    }

    it("createContext → execute → dispose round-trips", async () => {
      const { harness, close } = await open();
      const context = await harness.createContext();
      const result = await context.execute(source.returns(42));
      expect(result.outcome).toBe("returned");
      if (result.outcome === "returned") expect(result.value).toEqual(42);
      await context.dispose();
      await close();
    });

    it("the one-shot execute() is a context used once, then disposed", async () => {
      const { harness, close } = await open();
      const result = await harness.execute({ source: source.returns("one-shot") });
      expect(result.outcome).toBe("returned");
      if (result.outcome === "returned") expect(result.value).toBe("one-shot");
      await close();
    });

    it("a completion with no value reports no-value, not a null value", async () => {
      const { harness, close } = await open();
      const result = await harness.execute({ source: source.noValue() });
      expect(result.outcome).toBe("no-value");
      await close();
    });

    it("a program that raises is a result, not a rejection", async () => {
      const { harness, close } = await open();
      const result = await harness.execute({ source: source.throws("boom") });
      expect(result.outcome).toBe("threw");
      if (result.outcome === "threw") expect(result.error.message).toContain("boom");
      await close();
    });

    it("a function binding is reachable by name and its answer comes back", async () => {
      const { harness, close } = await open();
      const seen: unknown[] = [];
      const result = await harness.execute({
        source: source.callsBinding("recall", { q: "ping" }),
        bindings: {
          recall: async (input) => {
            seen.push(input);
            return { hits: 1 };
          },
        },
      });
      expect(seen).toEqual([{ q: "ping" }]);
      expect(result.outcome).toBe("returned");
      if (result.outcome === "returned") expect(result.value).toEqual({ hits: 1 });
      await close();
    });

    it("a nested binding is reachable through its namespace", async () => {
      const { harness, close } = await open();
      const result = await harness.execute({
        source: source.callsBinding("tools.search", { q: "nested" }),
        bindings: {
          tools: { search: async (input: unknown) => ({ echoed: input }) },
          tenantId: "acme",
        },
      });
      expect(result.outcome).toBe("returned");
      if (result.outcome === "returned") {
        expect(result.value).toEqual({ echoed: { q: "nested" } });
      }
      await close();
    });

    it("a namespace cannot be swapped out from under the program", async () => {
      const { harness, close } = await open();
      const result = await harness.execute({
        source: source.swapsBinding("tools.search"),
        bindings: { tools: { search: async () => "the original" } },
      });
      expect(result.outcome).toBe("returned");
      if (result.outcome === "returned") expect(result.value).toBe("the original");
      await close();
    });

    it("a value binding is reachable by name", async () => {
      const { harness, close } = await open();
      const result = await harness.execute({
        source: source.readsValue("sessionId"),
        bindings: { sessionId: "s-1" },
      });
      expect(result.outcome).toBe("returned");
      if (result.outcome === "returned") expect(result.value).toBe("s-1");
      await close();
    });

    it("stdout is a side channel — narration does not become the answer", async () => {
      const { harness, close } = await open();
      const result = await harness.execute({ source: source.writes("stdout", "narration") });
      expect(result.stdout).toContain("narration");
      expect(result.outcome).toBe("returned");
      if (result.outcome === "returned") expect(result.value).not.toBe("narration");
      await close();
    });

    it("a budget the provider does not declare is refused, not ignored", async () => {
      const { harness, close } = await open();
      const enforced = new Set(harness.capabilities().enforces);
      const unsupported = (["timeMs", "memoryMb", "outputBytes"] as const).find(
        (key) => !enforced.has(key),
      );
      if (unsupported !== undefined) {
        await expect(
          harness.createContext({ budgets: { [unsupported]: 1 } }),
        ).rejects.toMatchObject({ _tag: "CodeBudgetUnsupported" });
      }
      await close();
    });

    it("every declared budget is really enforced", async () => {
      const { harness, close } = await open();
      const enforced = harness.capabilities().enforces;
      for (const budget of enforced) {
        const exceeds = required(source.exceeds, `exceeds() for the declared budget "${budget}"`);
        const limit = budget === "outputBytes" ? 8 : 10;
        const result = await harness.execute({
          source: exceeds(budget, limit),
          budgets: { [budget]: limit },
        });
        if (budget === "outputBytes") {
          // The SHAPING budget: output is cut and the program still ANSWERS.
          // Asserting only the truncation would pass for a provider that
          // killed the run, which is the behavior this budget exists to avoid.
          expect(result.truncated.length).toBeGreaterThan(0);
          expect(result.stdout.length + result.stderr.length).toBeLessThanOrEqual(limit);
          expect(result.outcome).toBe("returned");
          if (result.outcome === "returned") expect(result.value).toBeDefined();
        } else {
          expect(result.outcome).toBe("budget-exceeded");
          if (result.outcome === "budget-exceeded") {
            expect(result.budget).toBe(budget);
            expect(result.limit).toBe(limit);
          }
        }
      }
      await close();
    });

    it("persistentContext is what the provider says it is — both ways", async () => {
      const { harness, close } = await open();
      const remembers = required(source.remembers, "remembers()");
      const recalls = required(source.recalls, "recalls()");
      const persists = harness.capabilities().persistentContext;

      const context = await harness.createContext();
      await context.execute(remembers("k", "carried"));
      const again = await context.execute(recalls("k"));

      if (persists) {
        expect(again.outcome).toBe("returned");
        if (again.outcome === "returned") expect(again.value).toBe("carried");
      } else {
        // The NEGATIVE claim has to be asserted too. `false` means state does
        // NOT survive — a provider that quietly persists anyway has a
        // cross-execution leak, and a suite that only checks the `true` arm
        // certifies it happily.
        if (again.outcome === "returned") expect(again.value).not.toBe("carried");
      }
      await context.dispose();

      // Isolation is the claim BOTH settings share: one context never reads
      // another's state, whatever `persistentContext` says about its own.
      const first = await harness.createContext();
      await first.execute(remembers("k", "first-context"));
      const second = await harness.createContext();
      const crossed = await second.execute(recalls("k"));
      if (crossed.outcome === "returned") expect(crossed.value).not.toBe("first-context");
      await first.dispose();
      await second.dispose();
      await close();
    });

    it("an abort mid-flight stops the PROGRAM, not just the promise", async () => {
      const { harness, close } = await open();
      const controller = new AbortController();
      // The sentinel is the point. A provider that "supports" abort by
      // sleeping and then throwing would satisfy a settles-with-CodeAborted
      // assertion while the program ran to completion behind it — so the
      // program is given a binding it reaches only if it kept going, and the
      // suite fails if that binding was ever called.
      let ranToCompletion = false;
      let programStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        programStarted = resolve;
      });
      const running = harness.execute({
        source: source.blocks(),
        signal: controller.signal,
        bindings: {
          started: async () => {
            programStarted();
            return null;
          },
          sentinel: async () => {
            ranToCompletion = true;
            return null;
          },
        },
      });
      await started;
      const abortedAt = Date.now();
      controller.abort("cancelled by conformance");

      await expect(running).rejects.toMatchObject({ _tag: "CodeAborted" });
      // Promptly: an abort that only lands when the program would have ended
      // anyway is not an abort.
      expect(Date.now() - abortedAt).toBeLessThan(2_000);
      expect(ranToCompletion).toBe(false);
      await close();
    });

    it("an abort in the same turn as the provider's execute is heard, not lost in its startup", async () => {
      const runtime = await probe.makeRuntime();
      let ranToCompletion = false;
      const context = await runtime.createContext({
        bindings: {
          started: async () => null,
          sentinel: async () => {
            ranToCompletion = true;
            return null;
          },
        },
      });
      const controller = new AbortController();
      const running = context.execute(source.blocks(), { signal: controller.signal });
      controller.abort("cancelled by conformance");

      await expect(running).rejects.toBeDefined();
      expect(ranToCompletion).toBe(false);
      await context.dispose();
      await runtime.dispose();
    });

    it("a durable binding answers on every engine: start once, then wait on what it returned", async () => {
      const { harness, close } = await open();
      const starts: unknown[] = [];
      const result = await harness.execute({
        source: source.callsBinding("tools.ask", { q: "color?" }),
        bindings: {
          tools: {
            ask: durableBinding({
              start: async (input, call) => {
                starts.push(input);
                return { asked: input, key: call.key };
              },
              wait: async (data, call) => ({ answer: "blue", sameKey: data.key === call.key }),
            }),
          },
        },
      });
      expect(starts).toEqual([{ q: "color?" }]);
      expect(result.outcome).toBe("returned");
      if (result.outcome === "returned")
        expect(result.value).toEqual({ answer: "blue", sameKey: true });
      await close();
    });

    it("the REQUESTED envelope names bindings without carrying their values", async () => {
      const { harness, journal, close } = await open();
      const program = source.callsBinding("tools.recall", { q: "audit" });
      await harness.execute({
        source: program,
        bindings: {
          tools: { recall: async () => "ok" },
          apiKey: "sk-do-not-journal-me",
        },
      });

      const events = await collect(journal);
      const requested = events.filter(
        (e) => e.name === "code:command:execute" && e.phase === "requested",
      );
      expect(requested).toHaveLength(1);

      const input = inputOf(requested[0]!);
      expect(input.source).toBe(program);
      expect(input.codeHash).toMatch(/^[0-9a-f]{64}$/);
      // DOTTED LEAF PATHS: what a guard vetoes on is exactly what was in scope,
      // down to the namespace it sat in.
      expect(input.bindings).toEqual(["apiKey", "tools.recall"]);
      // Scoped to the REQUESTED envelope on purpose. This is the claim the
      // harness can actually keep: it never copies a binding's value into the
      // record it writes. It is NOT a claim that a secret cannot reach the
      // journal by another route — see the pin below.
      expect(JSON.stringify(requested)).not.toContain("sk-do-not-journal-me");
      await close();
    });

    it("a program that RETURNS a binding value publishes it — the boundary, stated", async () => {
      const { harness, journal, close } = await open();
      await harness.execute({
        source: source.readsValue("apiKey"),
        bindings: { apiKey: "sk-returned-on-purpose" },
      });

      const events = await collect(journal);
      // The terminal envelope carries the RESULT, and the result is whatever
      // the program answered. A program that returns a secret has published
      // it; so has one that prints it. The harness withholds what IT knows,
      // not what the program chooses to say — redaction of results is the
      // adopter's policy layer, and a `guard({ codeExecute })` is where a binding too
      // sensitive to risk gets refused in the first place.
      expect(JSON.stringify(events)).toContain("sk-returned-on-purpose");
      await close();
    });
  });

  runSuspensionConformance(probe);
}

/**
 * The cases a `suspends: true` engine is held to. They read the capability from a
 * runtime, so against an engine that declares `false` every one of them reports as skipped.
 */
function runSuspensionConformance(probe: CodeConformanceProbe): void {
  const { source } = probe;

  describe(`Runtime suspension conformance — ${probe.label}`, () => {
    async function open(stateStore?: CodeStateStore): Promise<FakeCodeHarnessBundle> {
      return fakeCodeHarness({
        runtime: await probe.makeRuntime(),
        ...omitUndefined({ stateStore }),
      });
    }

    async function suspends(): Promise<boolean> {
      const { harness, close } = await open();
      const declared = harness.capabilities().suspends;
      await close();
      return declared;
    }

    /** Opens a FRESH runtime, starts `program` there, and suspends it once `ask` is waiting. */
    async function suspendWhileAsking(
      bindings: (ask: CodeDurableBinding) => CodeBindings,
      program: string,
      options: {
        readonly budgets?: { readonly timeMs: number };
        readonly stateStore?: CodeStateStore;
      } = {},
    ): Promise<{
      readonly suspended: CodeSuspended;
      readonly asked: Asking;
      readonly journaled: string;
    }> {
      const { budgets, stateStore } = options;
      const asked = asking();
      const { harness, journal, close } = await open(stateStore);
      const context = await harness.createContext({
        bindings: bindings(asked.binding),
        ...omitUndefined({ budgets }),
      });
      const running = context.execute(program);
      await asked.waiting;
      await context.suspend();
      const result = await running;
      await context.dispose();
      const journaled = JSON.stringify(await collect(journal));
      await close();
      return { suspended: expectSuspended(result), asked, journaled };
    }

    /** Resumes `state` in a FRESH runtime, the way a later process would. */
    async function resumeElsewhere(
      bindings: CodeBindings,
      state: CodeSuspendedState,
      stateStore?: CodeStateStore,
    ): Promise<CodeExecuteResult> {
      const { harness, close } = await open(stateStore);
      try {
        const context = await harness.createContext({ bindings });
        return await context.resume(state);
      } finally {
        await close();
      }
    }

    it("a run waiting on a durable call suspends, survives as JSON, and finishes in a fresh runtime", async ({
      skip,
    }) => {
      if (!(await suspends())) return skip();
      const callsInOrder = required(source.callsInOrder, "callsInOrder()");
      let before = 0;
      const plain = async (): Promise<unknown> => {
        before += 1;
        return "first";
      };
      const { suspended, asked } = await suspendWhileAsking(
        (ask) => ({ before: plain, tools: { ask } }),
        callsInOrder(["before", "tools.ask"], { q: "color?" }),
      );
      const key = asked.waits[0]!.key;
      expect(suspended.waitingOn).toEqual([
        { binding: "tools.ask", key, data: { question: { q: "color?" } } },
      ]);
      expect(asked.stopped()).toBe(true);

      const stored: CodeSuspendedState = JSON.parse(JSON.stringify(suspended.state));
      const later = asking({ answer: "blue" });
      const resumed = await resumeElsewhere(
        { before: plain, tools: { ask: later.binding } },
        stored,
      );

      expect(resumed.outcome).toBe("returned");
      if (resumed.outcome === "returned") expect(resumed.value).toEqual(["first", "blue"]);
      // A completed call is not repeated; a started durable call is not started again; the
      // wait that was cut off runs again, under the same key, with what start returned.
      expect(before).toBe(1);
      expect(asked.starts).toHaveLength(1);
      expect(later.starts).toHaveLength(0);
      expect(later.waits).toEqual([{ key, data: { question: { q: "color?" } } }]);
    });

    it("a plain call in flight refuses the suspend, and the execution goes on", async ({
      skip,
    }) => {
      if (!(await suspends())) return skip();
      const { harness, close } = await open();
      let entered!: () => void;
      const inFlight = new Promise<void>((resolve) => (entered = resolve));
      let finish!: (answer: unknown) => void;
      const context = await harness.createContext({
        bindings: {
          slow: () => {
            entered();
            return new Promise((resolve) => (finish = resolve));
          },
        },
      });
      const running = context.execute(source.callsBinding("slow", {}));
      await inFlight;

      await expect(context.suspend()).rejects.toMatchObject({
        _tag: "CodeSuspendRefused",
        inFlight: [{ binding: "slow" }],
      });
      finish("done");
      const result = await running;
      expect(result.outcome).toBe("returned");
      if (result.outcome === "returned") expect(result.value).toBe("done");
      await context.dispose();
      await close();
    });

    it("value bindings and budgets travel with the state; functions are the resuming context's", async ({
      skip,
    }) => {
      if (!(await suspends())) return skip();
      const callsThenReads = required(source.callsThenReads, "callsThenReads()");
      const { suspended } = await suspendWhileAsking(
        (ask) => ({ tools: { ask }, mood: "when it stopped" }),
        callsThenReads("tools.ask", "mood"),
      );
      const later = asking({ answer: "ok" });
      const resumed = await resumeElsewhere(
        { tools: { ask: later.binding }, mood: "when it resumed" },
        suspended.state,
      );
      expect(resumed.outcome).toBe("returned");
      if (resumed.outcome === "returned") expect(resumed.value).toBe("when it stopped");
      expect(later.waits).toHaveLength(1);
    });

    it("a resume cannot raise the ceiling the execution started under", async ({ skip }) => {
      if (!(await suspends())) return skip();
      const { harness, close } = await open();
      const enforcesTime = harness.capabilities().enforces.includes("timeMs");
      await close();
      if (!enforcesTime) return skip();
      const callsThenExceeds = required(source.callsThenExceeds, "callsThenExceeds()");
      const limit = 200;
      const { suspended } = await suspendWhileAsking(
        (ask) => ({ tools: { ask } }),
        callsThenExceeds("tools.ask", limit),
        { budgets: { timeMs: limit } },
      );
      const resumed = await resumeElsewhere(
        { tools: { ask: asking({ answer: "ok" }).binding } },
        suspended.state,
      );
      expect(resumed.outcome).toBe("budget-exceeded");
      if (resumed.outcome === "budget-exceeded") {
        expect(resumed.budget).toBe("timeMs");
        expect(resumed.limit).toBe(limit);
      }
    });

    it("a state is refused, typed, under other binding names, from another engine, or as noise", async ({
      skip,
    }) => {
      if (!(await suspends())) return skip();
      const callsInOrder = required(source.callsInOrder, "callsInOrder()");
      const { suspended } = await suspendWhileAsking(
        (ask) => ({ tools: { ask } }),
        callsInOrder(["tools.ask"], {}),
      );
      const ask = asking({ answer: "ok" }).binding;

      await expect(resumeElsewhere({ kit: { ask } }, suspended.state)).rejects.toMatchObject({
        _tag: "CodeStateIncompatible",
      });
      await expect(
        resumeElsewhere({ tools: { ask } }, { ...suspended.state, engine: "elsewhere" }),
      ).rejects.toMatchObject({ _tag: "CodeStateIncompatible", engine: "elsewhere" });
      await expect(
        resumeElsewhere(
          { tools: { ask } },
          { engine: suspended.state.engine, data: "not a suspended state" },
        ),
      ).rejects.toMatchObject({ _tag: "CodeStateMalformed" });
    });

    it("with a state store, the journal carries a reference and a fresh runtime resumes through the store", async ({
      skip,
    }) => {
      if (!(await suspends())) return skip();
      const callsInOrder = required(source.callsInOrder, "callsInOrder()");
      const store = fakeStateStore();
      const { suspended, journaled } = await suspendWhileAsking(
        (ask) => ({ tools: { ask } }),
        callsInOrder(["tools.ask"], { q: "color?" }),
        { stateStore: store },
      );
      const reference = suspended.state;
      if ("data" in reference) throw new Error("expected a reference, got the state");
      const kept = store.states.get(reference.ref);
      expect(kept?.engine).toBe(reference.engine);
      expect(store.puts).toEqual([
        {
          stateHash: reference.stateHash,
          contextId: expect.any(String),
          waitingOn: suspended.waitingOn,
        },
      ]);
      expect(journaled).not.toContain(JSON.stringify(kept?.data).slice(1, -1));
      expect(journaled).toContain(reference.ref);

      const later = asking({ answer: "blue" });
      const { harness, journal, close } = await open(store);
      const context = await harness.createContext({ bindings: { tools: { ask: later.binding } } });
      const resumed = await context.resume(JSON.parse(JSON.stringify(reference)));
      expect(resumed.outcome).toBe("returned");
      if (resumed.outcome === "returned") expect(resumed.value).toEqual(["blue"]);
      const requested = (await collect(journal)).find(
        (e) => e.name === "code:command:resume" && e.phase === "requested",
      );
      expect(requested?.payload).toMatchObject({
        state: reference,
        stateHash: reference.stateHash,
      });
      await close();
    });

    it("a reference the store cannot honor is CodeStateUnavailable, missing or mismatched", async ({
      skip,
    }) => {
      if (!(await suspends())) return skip();
      const callsInOrder = required(source.callsInOrder, "callsInOrder()");
      const store = fakeStateStore();
      const { suspended } = await suspendWhileAsking(
        (ask) => ({ tools: { ask } }),
        callsInOrder(["tools.ask"], {}),
        { stateStore: store },
      );
      const reference = suspended.state;
      if ("data" in reference) throw new Error("expected a reference, got the state");
      const kept = store.states.get(reference.ref)!;
      const ask = asking({ answer: "ok" }).binding;

      await expect(resumeElsewhere({ tools: { ask } }, reference)).rejects.toMatchObject({
        _tag: "CodeStateUnavailable",
        reason: "missing",
      });
      store.states.set(reference.ref, { ...kept, data: `${kept.data} ` });
      await expect(resumeElsewhere({ tools: { ask } }, reference, store)).rejects.toMatchObject({
        _tag: "CodeStateUnavailable",
        reason: "mismatch",
      });
      store.states.delete(reference.ref);
      await expect(resumeElsewhere({ tools: { ask } }, reference, store)).rejects.toMatchObject({
        _tag: "CodeStateUnavailable",
        reason: "missing",
      });
    });

    it("a state over the engine's ceiling refuses the suspend, and the run goes on", async ({
      skip,
    }) => {
      if (!(await suspends()) || probe.makeRuntimeWithStateCeiling === undefined) return skip();
      const callsInOrder = required(source.callsInOrder, "callsInOrder()");
      const asked = asking();
      const { harness, close } = await fakeCodeHarness({
        runtime: await probe.makeRuntimeWithStateCeiling(64),
      });
      const context = await harness.createContext({ bindings: { tools: { ask: asked.binding } } });
      const running = context.execute(callsInOrder(["tools.ask"], {}));
      await asked.waiting;

      await expect(context.suspend()).rejects.toMatchObject({
        _tag: "CodeSuspendRefused",
        inFlight: [],
      });
      expect(asked.stopped()).toBe(false);
      await context.dispose();
      await expect(running).rejects.toMatchObject({ _tag: "CodeAborted" });
      await close();
    });
  });
}

/** A durable binding that records its phases and answers only if given an answer. */
interface Asking {
  readonly binding: CodeDurableBinding;
  readonly starts: unknown[];
  readonly waits: { readonly key: string; readonly data: unknown }[];
  /** Settles once `wait` is running. */
  readonly waiting: Promise<void>;
  /** Whether a `wait` was stopped by its signal. */
  stopped(): boolean;
}

function asking(reply?: { readonly answer: unknown }): Asking {
  const starts: unknown[] = [];
  const waits: { readonly key: string; readonly data: unknown }[] = [];
  let stopped = false;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => (entered = resolve));
  const binding = durableBinding({
    start: async (input) => {
      starts.push(input);
      return { question: input };
    },
    wait: (data, call) => {
      waits.push({ key: call.key, data });
      entered();
      if (reply !== undefined) return Promise.resolve(reply.answer);
      return new Promise((_resolve, reject) => {
        const stop = (): void => {
          stopped = true;
          reject(new Error("stopped"));
        };
        if (call.signal.aborted) stop();
        else call.signal.addEventListener("abort", stop, { once: true });
      });
    },
  });
  return { binding, starts, waits, waiting, stopped: () => stopped };
}

function expectSuspended(result: CodeExecuteResult): CodeSuspended {
  expect(result.outcome).toBe("suspended");
  if (result.outcome !== "suspended") throw new Error(`expected suspended, got ${result.outcome}`);
  return result;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * A vocabulary entry the provider's own capability claim makes mandatory. A
 * missing one is a broken PROBE, not a failing runtime, so it reads as a
 * precondition rather than as an assertion about the system under test.
 */
function required<T>(entry: T | undefined, what: string): T {
  if (entry === undefined) throw new Error(`code conformance: the probe must supply ${what}`);
  return entry;
}

async function collect(journal: MemoryJournal): Promise<readonly ProtocolEvent[]> {
  const chunk = await Effect.runPromise(
    Stream.runCollect(journal.readByQuery({}, "beginning")).pipe(Effect.orDie),
  );
  return Chunk.toReadonlyArray(chunk);
}

/** The `requested` envelope carries the command input as its payload. */
function inputOf(event: ProtocolEvent): CodeExecuteInput {
  return event.payload as CodeExecuteInput;
}
