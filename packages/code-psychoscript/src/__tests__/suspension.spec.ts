/**
 * Suspension facts of this engine that the neutral suite cannot state: how build pinning
 * surfaces, which binding changes a state survives, and what the ledger carries across.
 */

import { describe, expect, it } from "vitest";
import {
  durableBinding,
  type CodeBindings,
  type CodeContext,
  type CodeDurableBinding,
  type CodeExecuteResult,
  type CodeSuspended,
} from "@agentick/code";
import { fakeCodeHarness } from "@agentick/code/testing";

import { psychoscriptRuntime } from "../runtime.js";
import { psychoscriptRuntimeInstance } from "../testing/psychoscript-runtime-instance.js";

async function context(
  bindings: CodeBindings,
  budgets?: { readonly outputBytes: number },
): Promise<CodeContext> {
  const { harness } = await fakeCodeHarness({ runtime: psychoscriptRuntimeInstance() });
  return harness.createContext({ bindings, ...(budgets === undefined ? {} : { budgets }) });
}

/** A durable call that waits until stopped, and says when it is waiting. */
function parked(onCancel?: (data: unknown) => void): {
  binding: CodeDurableBinding;
  waiting: Promise<void>;
} {
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => (entered = resolve));
  const binding = durableBinding({
    start: async (input) => ({ asked: input }),
    wait: (_data, call) =>
      new Promise((_resolve, reject) => {
        entered();
        call.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      }),
    ...(onCancel === undefined
      ? {}
      : { cancel: async (data: { asked: unknown }) => onCancel(data) }),
  });
  return { binding, waiting };
}

const answered = (answer: unknown): CodeDurableBinding =>
  durableBinding({ start: async (input) => input, wait: async () => answer });

async function suspendedAt(
  bindings: CodeBindings,
  source: string,
  waiting: Promise<void>,
  budgets?: { readonly outputBytes: number },
): Promise<CodeSuspended> {
  const open = await context(bindings, budgets);
  const running = open.execute(source);
  await waiting;
  await open.suspend();
  return expectSuspended(await running);
}

function expectSuspended(result: CodeExecuteResult): CodeSuspended {
  if (result.outcome !== "suspended") throw new Error(`expected suspended, got ${result.outcome}`);
  return result;
}

describe("psychoscript suspension", () => {
  it("a state from another psychoscript build is CodeStateIncompatible, not a crash", async () => {
    const ask = parked();
    const suspended = await suspendedAt(
      { tools: { ask: ask.binding } },
      `return await tools.ask({});`,
      ask.waiting,
    );
    if (!("data" in suspended.state)) throw new Error("expected the state, got a reference");
    const snapshot = JSON.parse(suspended.state.data);
    snapshot.header.build = "0000000000000000";

    const later = await context({ tools: { ask: answered("ok") } });
    await expect(
      later.resume({ engine: suspended.state.engine, data: JSON.stringify(snapshot) }),
    ).rejects.toMatchObject({ _tag: "CodeStateIncompatible", engine: "psychoscript" });
  });

  it("a state ceiling that is not a positive integer is refused at configuration", () => {
    expect(() => psychoscriptRuntime({ maxStateBytes: 0 })).toThrow(RangeError);
    expect(() => psychoscriptRuntime({ maxStateBytes: 1.5 })).toThrow(RangeError);
  });

  it("a state pins the names it can call: new data and a tool added under a namespace are fine", async () => {
    const ask = parked();
    const suspended = await suspendedAt(
      { tools: { ask: ask.binding }, config: { rows: 5 } },
      `return [await tools.ask({}), config.rows];`,
      ask.waiting,
    );

    const grown = await context({
      tools: { ask: answered("ok"), search: async () => "new" },
      today: "2026-12-12",
    });
    expect(await grown.resume(suspended.state)).toMatchObject({
      outcome: "returned",
      value: ["ok", 5],
    });

    const callable = await context({
      tools: { ask: answered("ok") },
      config: { rows: 5 },
      now: async () => 0,
    });
    await expect(callable.resume(suspended.state)).rejects.toMatchObject({
      _tag: "CodeStateIncompatible",
    });
  });

  it("a tool removed from a namespace leaves the state resumable, and fails where it is called", async () => {
    const ask = parked();
    const suspended = await suspendedAt(
      { tools: { ask: ask.binding, search: async () => "old" } },
      `const answer = await tools.ask({}); try { await tools.search({}); } catch (error) { return [answer, error.message]; }`,
      ask.waiting,
    );
    const shrunk = await context({ tools: { ask: answered("ok") } });
    expect(await shrunk.resume(suspended.state)).toMatchObject({
      outcome: "returned",
      value: ["ok", "tools.search is not a function"],
    });
  });

  it("a run busy computing suspends between steps, waiting on nothing, and finishes on resume", async () => {
    const open = await context({});
    const running = open.execute(
      `let total = 0; for (let i = 0; i < 1e7; i++) total += i; return total;`,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await open.suspend();
    const suspended = expectSuspended(await running);
    expect(suspended.waitingOn).toEqual([]);

    const later = await context({});
    expect(await later.resume(suspended.state)).toMatchObject({
      outcome: "returned",
      value: 49_999_995_000_000,
    });
  });

  it("a durable call's start is not suspendable while it runs", async () => {
    let entered!: () => void;
    const starting = new Promise<void>((resolve) => (entered = resolve));
    const slowStart = durableBinding({
      start: () => {
        entered();
        return new Promise<{ readonly id: number }>(() => {});
      },
      wait: async () => "never",
    });
    const open = await context({ tools: { ask: slowStart } });
    const running = open.execute(`return await tools.ask({});`).catch(() => undefined);
    await starting;
    await expect(open.suspend()).rejects.toMatchObject({
      _tag: "CodeSuspendRefused",
      inFlight: [{ binding: "tools.ask" }],
    });
    await open.dispose();
    await running;
  });

  it("start must return JSON a state can keep", async () => {
    const open = await context({
      tools: {
        ask: durableBinding({ start: async () => new Map(), wait: async () => "unreached" }),
      },
    });
    const result = await open.execute(`return await tools.ask({});`);
    expect(result.outcome).toBe("threw");
    if (result.outcome === "threw")
      expect(result.error.message).toContain("start must return JSON");
  });

  it("cancel runs with start's data when the execution is aborted while it waits", async () => {
    const cancelled: unknown[] = [];
    const ask = parked((data) => cancelled.push(data));
    const { harness, close } = await fakeCodeHarness({ runtime: psychoscriptRuntimeInstance() });
    const controller = new AbortController();
    const running = harness.execute({
      source: `return await tools.ask({ q: 1 });`,
      bindings: { tools: { ask: ask.binding } },
      signal: controller.signal,
    });
    await ask.waiting;
    controller.abort("the user left");
    await expect(running).rejects.toMatchObject({ _tag: "CodeAborted" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancelled).toEqual([{ asked: { q: 1 } }]);
    await close();
  });

  it("the output ceiling spans the whole execution, across a resume", async () => {
    const ask = parked();
    const suspended = await suspendedAt(
      { tools: { ask: ask.binding } },
      `console.log("1234567"); await tools.ask({}); console.log("abcdefgh"); return "done";`,
      ask.waiting,
      { outputBytes: 12 },
    );
    expect(suspended.stdout).toBe("1234567\n");

    const later = await context({ tools: { ask: answered("ok") } });
    const resumed = await later.resume(suspended.state);
    expect(resumed).toMatchObject({
      outcome: "returned",
      value: "done",
      stdout: "abcd",
      truncated: ["stdout"],
    });
  });
});
