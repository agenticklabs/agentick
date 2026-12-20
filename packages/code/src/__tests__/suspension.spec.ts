/**
 * Suspension invariants of the ENVELOPE: what the harness refuses before a provider
 * is touched, what it journals, and how it holds a provider to the outcome. The engine-side
 * claims are the conformance suite's.
 */

import { describe, expect, it } from "vitest";
import { Chunk, Effect, Stream } from "effect";
import type { MemoryJournal } from "@agentick/runtime";
import type { ProtocolEvent } from "@agentick/spec";

import { durableBinding, flattenBindings } from "../bindings.js";
import { CodeSuspendRefused } from "../errors.js";
import { sha256Hex } from "../code-hash.js";
import type {
  CodeContext,
  CodeDurableBinding,
  CodeEngineState,
  CodeExecuteResult,
  CodeResumeInput,
  CodeStateStore,
  CodeSuspended,
  CodeSuspendedState,
  Runtime,
} from "../contract.js";
import { fakeCodeHarness, type FakeCodeHarnessBundle } from "../testing/fake-code-harness.js";
import { fakeCode } from "../testing/fake-code.js";
import { fakeStateStore } from "../testing/fake-state-store.js";
import { fakeCodeSource } from "../testing/fake-code-probe.js";

async function events(journal: MemoryJournal): Promise<readonly ProtocolEvent[]> {
  const chunk = await Effect.runPromise(
    Stream.runCollect(journal.readByQuery({}, "beginning")).pipe(Effect.orDie),
  );
  return Chunk.toReadonlyArray(chunk);
}

/** A durable call that waits until stopped, and says when it is waiting. */
function waitingAsk(): { readonly binding: CodeDurableBinding; readonly waiting: Promise<void> } {
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => (entered = resolve));
  const binding = durableBinding({
    start: async (input) => ({ asked: input }),
    wait: (_data, call) =>
      new Promise((_resolve, reject) => {
        entered();
        call.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      }),
  });
  return { binding, waiting };
}

function inline(state: CodeSuspendedState): CodeEngineState {
  if (!("data" in state)) throw new Error("expected the state itself, got a reference");
  return state;
}

async function suspendedIn(
  bundle: FakeCodeHarnessBundle,
): Promise<{ readonly context: CodeContext; readonly suspended: CodeSuspended }> {
  const ask = waitingAsk();
  const context = await bundle.harness.createContext({
    bindings: { tools: { ask: ask.binding } },
    budgets: { timeMs: 1_000 },
  });
  const running = context.execute(fakeCodeSource.callsBinding("tools.ask", { q: 1 }));
  await ask.waiting;
  await context.suspend();
  const result = await running;
  if (result.outcome !== "suspended") throw new Error(`expected suspended, got ${result.outcome}`);
  return { context, suspended: result };
}

describe("CodeHarness — suspension", () => {
  it("an engine that does not suspend refuses both doors before the provider is touched", async () => {
    const { harness, close } = await fakeCodeHarness({ runtime: fakeCode() });
    const context = await harness.createContext();
    await expect(context.suspend()).rejects.toMatchObject({ _tag: "CodeSuspendUnsupported" });
    await expect(context.resume({ engine: "fake", data: "{}" })).rejects.toMatchObject({
      _tag: "CodeSuspendUnsupported",
    });
    await close();
  });

  it("a suspend with nothing in flight resolves at once", async () => {
    const { harness, close } = await fakeCodeHarness({ runtime: fakeCode({ suspends: true }) });
    const context = await harness.createContext();
    await expect(context.suspend()).resolves.toBeUndefined();
    await close();
  });

  it("the suspension is the execute op's terminal; the resume is its own op, without budgets", async () => {
    const bundle = await fakeCodeHarness({ runtime: fakeCode({ suspends: true }) });
    const { context, suspended } = await suspendedIn(bundle);
    const answered = durableBinding({ start: async (input) => input, wait: async () => "ok" });
    const later = await bundle.harness.createContext({ bindings: { tools: { ask: answered } } });
    expect(await later.resume(suspended.state)).toMatchObject({ outcome: "returned", value: "ok" });

    const all = await events(bundle.journal);
    const executeTerminal = all.find(
      (e) => e.name === "code:command:execute" && e.phase === "terminal",
    );
    expect(JSON.stringify(executeTerminal?.payload)).toContain('"outcome":"suspended"');

    const resumes = all.filter((e) => e.name === "code:command:resume");
    expect(resumes.map((e) => e.phase)).toEqual(["requested", "terminal"]);
    const input = resumes[0]!.payload as CodeResumeInput;
    expect(input).toEqual({
      contextId: later.id,
      state: suspended.state,
      stateHash: await sha256Hex(inline(suspended.state).data),
      bindings: ["tools.ask"],
    });
    expect(resumes[0]!.scope?.codeContextId).toBe(later.id);
    await context.dispose();
    await bundle.close();
  });

  it("a guard on codeResume vetoes a continuation before the provider is touched", async () => {
    const bundle = await fakeCodeHarness({ runtime: fakeCode({ suspends: true }) });
    const { suspended } = await suspendedIn(bundle);
    let waited = false;
    const watched = durableBinding({
      start: async (input) => input,
      wait: async () => {
        waited = true;
        return "ok";
      },
    });
    bundle.harness.guard({ codeResume: () => ({ kind: "veto", reason: "stale" }) });
    const later = await bundle.harness.createContext({ bindings: { tools: { ask: watched } } });
    await expect(later.resume(suspended.state)).rejects.toBeTruthy();
    expect(waited).toBe(false);
    await bundle.close();
  });

  it("fx.resume composes in the caller's fiber", async () => {
    const bundle = await fakeCodeHarness({ runtime: fakeCode({ suspends: true }) });
    const { suspended } = await suspendedIn(bundle);
    const answered = durableBinding({ start: async (input) => input, wait: async () => "via fx" });
    const later = await bundle.harness.createContext({ bindings: { tools: { ask: answered } } });
    const result = await Effect.runPromise(
      bundle.harness.fx.resume({ contextId: later.id, state: suspended.state }),
    );
    expect(result).toMatchObject({ outcome: "returned", value: "via fx" });
    await bundle.close();
  });

  it("a provider answering suspended without declaring it breaks the result contract", async () => {
    const liar: Runtime = {
      capabilities: { name: "liar", enforces: [], persistentContext: false, suspends: false },
      createContext: async () => ({
        execute: async (): Promise<CodeExecuteResult> => ({
          outcome: "suspended",
          state: { engine: "liar", data: "{}" },
          waitingOn: [],
          stdout: "",
          stderr: "",
          truncated: [],
          durationMs: 0,
        }),
        dispose: async () => {},
      }),
      dispose: async () => {},
    };
    const { harness, close } = await fakeCodeHarness({ runtime: liar });
    await expect(harness.execute({ source: "anything" })).rejects.toMatchObject({
      _tag: "CodeResultInvalid",
    });
    await close();
  });

  it("a provider's refusal passes through typed; any other suspend failure is the runtime's", async () => {
    /** Runs until aborted, and fails every suspend with `failure`. */
    async function stubborn(failure: Error): Promise<{
      readonly bundle: FakeCodeHarnessBundle;
      readonly context: CodeContext;
    }> {
      let started!: () => void;
      const running = new Promise<void>((resolve) => (started = resolve));
      const runtime: Runtime = {
        capabilities: { name: "stubborn", enforces: [], persistentContext: false, suspends: true },
        createContext: async () => ({
          execute: (_source, options) =>
            new Promise<CodeExecuteResult>((_resolve, reject) => {
              started();
              options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            }),
          suspend: () => Promise.reject(failure),
          resume: () => Promise.reject(new Error("unused")),
          dispose: async () => {},
        }),
        dispose: async () => {},
      };
      const bundle = await fakeCodeHarness({ runtime });
      const context = await bundle.harness.createContext();
      void context.execute("anything").catch(() => undefined);
      await running;
      return { bundle, context };
    }

    const refusing = await stubborn(
      new CodeSuspendRefused({ provider: "stubborn", inFlight: [{ binding: "slow", key: "k" }] }),
    );
    await expect(refusing.context.suspend()).rejects.toMatchObject({
      _tag: "CodeSuspendRefused",
      inFlight: [{ binding: "slow", key: "k" }],
    });
    await refusing.bundle.close();

    const broken = await stubborn(new Error("engine fell over"));
    await expect(broken.context.suspend()).rejects.toMatchObject({
      _tag: "CodeRuntimeFailed",
      phase: "suspend",
    });
    await broken.bundle.close();
  });
});

describe("CodeHarness — a state store", () => {
  it("a store that fails to keep a state leaves it in the result, rather than losing the run", async () => {
    const failing: CodeStateStore = {
      put: () => Promise.reject(new Error("bucket unreachable")),
      get: () => Promise.reject(new Error("unused")),
    };
    const bundle = await fakeCodeHarness({
      runtime: fakeCode({ suspends: true }),
      stateStore: failing,
    });
    const { suspended } = await suspendedIn(bundle);
    expect("data" in suspended.state).toBe(true);
    await bundle.close();
  });

  it("a state handed back whole still resumes when a store is configured", async () => {
    const plain = await fakeCodeHarness({ runtime: fakeCode({ suspends: true }) });
    const { suspended } = await suspendedIn(plain);
    await plain.close();

    const stored = await fakeCodeHarness({
      runtime: fakeCode({ suspends: true }),
      stateStore: fakeStateStore(),
    });
    const answered = durableBinding({ start: async (input) => input, wait: async () => "ok" });
    const later = await stored.harness.createContext({ bindings: { tools: { ask: answered } } });
    expect(await later.resume(suspended.state)).toMatchObject({ outcome: "returned", value: "ok" });
    await stored.close();
  });
});

describe("durable bindings in the walk", () => {
  it("are leaves the audit record names, lowered to start-then-wait for any engine", async () => {
    const ask = durableBinding({
      start: async (input) => ({ id: input }),
      wait: async (data) => ({ answered: data }),
    });
    const flat = flattenBindings({ tools: { ask }, tenantId: "acme" });
    expect(flat.names).toEqual(["tenantId", "tools.ask"]);
    expect(flat.durables.get("tools.ask")).toBe(ask);
    expect(await flat.functions.get("tools.ask")!(7)).toEqual({ answered: { id: 7 } });
  });

  it("a plain record with start and wait is a namespace, not a durable binding", () => {
    const flat = flattenBindings({
      job: { start: async () => null, wait: async () => null },
    });
    expect(flat.names).toEqual(["job.start", "job.wait"]);
    expect(flat.durables.size).toBe(0);
  });
});
