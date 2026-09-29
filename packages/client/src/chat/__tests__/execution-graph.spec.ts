import type { Cost, StreamEvent } from "@agentick/spec";
import { describe, expect, it } from "vitest";

import { toChatMessages } from "../messages.js";
import { createRunFold } from "../run-fold.js";
import { executionGraph } from "../selectors.js";
import type { ExecutionGraph } from "../types.js";
import { childEvents, streamEvent, streamedText } from "./entries.js";

const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;

/**
 * A run as the store renders it: the fold, projected as the one message it becomes.
 * The text is built after `events` so its sequence numbers follow theirs.
 */
function run(...events: StreamEvent[]) {
  const fold = createRunFold({ sessionId: "session-1", order: 1 });
  const read = (): ExecutionGraph => {
    const [message] = toChatMessages([], { runs: [fold.snapshot()] });
    return executionGraph(message!)!;
  };
  const push = (...more: StreamEvent[]) => more.forEach((event) => fold.apply(event));
  push(...events, ...streamedText("…"));
  return {
    read,
    push,
    settle: () => {
      fold.settle(undefined, false);
      return read();
    },
  };
}

const graph = (...events: StreamEvent[]): ExecutionGraph => run(...events).settle();

const cost = (amountMicros: number, rateRef = "card@2026-07"): Cost => ({
  amountMicros,
  currency: "USD",
  rateRef,
});

/** One tick as the session projects it: the lifecycle pair, both carrying the cost stamp. */
const tickPair = (tickIndex: number, priced?: Cost): StreamEvent[] => [
  streamEvent({ type: "tick-start", tickIndex, tick: tickIndex }),
  streamEvent({
    type: "tick-end",
    tickIndex,
    tick: tickIndex,
    shouldContinue: false,
    stopReason: "end_turn",
    usage: USAGE,
    ...(priced ? { cost: priced } : {}),
  }),
  streamEvent({
    type: "tick",
    tickIndex,
    tick: tickIndex,
    stopReason: "end_turn",
    usage: USAGE,
    durationMs: 1_200,
    ...(priced ? { cost: priced } : {}),
  }),
];

describe("the tick spine", () => {
  it("records ONE tick for the lifecycle pair the session emits", () => {
    const g = graph(...tickPair(1, cost(4_200)));

    expect(g.ticks).toHaveLength(1);
    expect(g.ticks[0]).toMatchObject({
      index: 1,
      settled: true,
      stopReason: "end_turn",
      durationMs: 1_200,
    });
  });

  it("keeps ticks in order across a multi-tick turn", () => {
    expect(graph(...tickPair(1), ...tickPair(2), ...tickPair(3)).ticks.map((t) => t.index)).toEqual(
      [1, 2, 3],
    );
  });

  it("merges rather than overwrites — the summary's duration does not erase the end's stop reason", () => {
    const g = graph(
      streamEvent({ type: "tick-start", tickIndex: 1 }),
      streamEvent({
        type: "tick-end",
        tickIndex: 1,
        shouldContinue: true,
        stopReason: "tool_use",
        usage: USAGE,
        cost: cost(1_000),
      }),
      streamEvent({
        type: "tick",
        tickIndex: 1,
        stopReason: "tool_use",
        usage: USAGE,
        durationMs: 900,
      }),
    );

    expect(g.ticks[0]).toMatchObject({ durationMs: 900, stopReason: "tool_use" });
    expect(g.ticks[0]?.cost).toEqual(cost(1_000));
  });

  it("reports the OPEN tick as current, not merely the last one seen", () => {
    const g = run(
      ...tickPair(1),
      streamEvent({ type: "tick-start", tickIndex: 2, tick: 2 }),
    ).read();

    expect(g.currentTick?.index).toBe(2);
    expect(g.currentTick?.settled).toBe(false);
  });

  it("has no current tick before the first one starts", () => {
    const g = run(streamEvent({ type: "execution-start" })).read();

    expect(g.currentTick).toBeUndefined();
    expect(g.ticks).toEqual([]);
  });

  it("falls back to the last tick once everything has settled", () => {
    const g = graph(...tickPair(1), ...tickPair(2));

    expect(g.currentTick?.index).toBe(2);
    expect(g.currentTick?.settled).toBe(true);
  });
});

describe("the cost plane", () => {
  it("accumulates across ticks, exactly, in micro-units", () => {
    const g = graph(
      ...tickPair(1, cost(4_200)),
      ...tickPair(2, cost(1_300)),
      ...tickPair(3, cost(500)),
    );

    expect(g.cost).toMatchObject({
      kind: "complete",
      amountMicros: 6_000,
      currency: "USD",
      ticks: 3,
    });
  });

  it("does NOT double-count the tick lifecycle pair", () => {
    expect(graph(...tickPair(1, cost(4_200))).cost).toMatchObject({
      amountMicros: 4_200,
      ticks: 1,
    });
  });

  it("degrades to PARTIAL when any tick is unpriced — never folds one in as zero", () => {
    expect(graph(...tickPair(1, cost(4_200)), ...tickPair(2)).cost).toMatchObject({
      kind: "partial",
      amountMicros: 4_200,
      pricedTicks: 1,
      unpricedTicks: 1,
    });
  });

  it("reads as unpriced, not zero, when no tick carried a rate", () => {
    expect(graph(...tickPair(1), ...tickPair(2)).cost).toMatchObject({
      kind: "partial",
      pricedTicks: 0,
      unpricedTicks: 2,
    });
  });

  it("says nothing at all before a tick has been seen", () => {
    expect(graph(streamEvent({ type: "execution-start" })).cost).toBeUndefined();
  });

  it("ticks up as the stream delivers each tick", () => {
    const live = run(...tickPair(1, cost(1_000)));
    expect(live.read().cost).toMatchObject({ amountMicros: 1_000 });

    live.push(...tickPair(2, cost(2_500)));
    expect(live.read().cost).toMatchObject({ amountMicros: 3_500 });
  });
});

describe("phase", () => {
  it("is `generating` while a tick is open and nothing is dispatching", () => {
    const g = run(
      streamEvent({ type: "execution-start" }),
      streamEvent({ type: "tick-start", tickIndex: 1 }),
      ...streamedText("thinking it over", 1, 1),
    ).read();

    expect(g.phase).toBe("generating");
  });

  it("is `calling` while a dispatch is in flight", () => {
    const g = run(
      streamEvent({ type: "tick-start", tickIndex: 1 }),
      streamEvent({ type: "tool-call", callId: "c1", name: "search", input: { query: "roof" } }),
      streamEvent({ type: "tool-dispatch-start", callId: "c1", name: "search", via: "model" }),
    ).read();

    expect(g.phase).toBe("calling");
    expect(g.running.map((call) => call.callId)).toEqual(["c1"]);
  });

  it("leaves `calling` when the dispatch lands", () => {
    const live = run(
      streamEvent({ type: "tool-call", callId: "c1", name: "search", input: {} }),
      streamEvent({ type: "tool-dispatch-start", callId: "c1", name: "search", via: "model" }),
    );
    expect(live.read().phase).toBe("calling");

    live.push(
      streamEvent({
        type: "tool-dispatch-end",
        callId: "c1",
        name: "search",
        outcome: "succeeded",
        durationMs: 40,
      }),
    );

    expect(live.read().phase).toBe("generating");
    expect(live.read().running).toEqual([]);
  });

  it("is `settled` once the execution ends, whatever was in flight", () => {
    const g = run(
      streamEvent({ type: "tool-call", callId: "c1", name: "search", input: {} }),
      streamEvent({ type: "tool-dispatch-start", callId: "c1", name: "search", via: "model" }),
      streamEvent({ type: "execution-end", stopReason: "aborted", aborted: true }),
    ).read();

    expect(g.phase).toBe("settled");
    expect(g.settled).toBe(true);
  });
});

describe("spawned children", () => {
  it("records a child from the spawn pair, with the call that caused it", () => {
    const g = graph(
      streamEvent({ type: "tool-call", callId: "c1", name: "delegate", input: {} }),
      streamEvent({ type: "tool-dispatch-start", callId: "c1", name: "delegate", via: "model" }),
      streamEvent({
        type: "spawn-start",
        spawnSessionId: "child-1",
        spawnExecutionId: "exec-child-1",
        originCallId: "c1",
      }),
      streamEvent({ type: "spawn-end", spawnSessionId: "child-1", isError: false }),
    );

    expect(g.children).toEqual([
      {
        sessionId: "child-1",
        executionId: "exec-child-1",
        originCallId: "c1",
        settled: true,
        isError: false,
      },
    ]);
  });

  it("records a host-driven spawn, which owns no tool call", () => {
    const g = graph(
      streamEvent({
        type: "spawn-start",
        spawnSessionId: "child-1",
        spawnExecutionId: "exec-child-1",
      }),
    );

    expect(g.children).toHaveLength(1);
    expect(g.children[0]?.originCallId).toBeUndefined();
    expect(g.children[0]?.settled).toBe(false);
  });

  it("carries a failed child's disposition", () => {
    const g = graph(
      streamEvent({
        type: "spawn-start",
        spawnSessionId: "child-1",
        spawnExecutionId: "exec-child-1",
      }),
      streamEvent({ type: "spawn-end", spawnSessionId: "child-1", isError: true }),
    );

    expect(g.children[0]).toMatchObject({ settled: true, isError: true });
  });

  it("carries nothing of the child's interior", () => {
    const g = graph(
      streamEvent({
        type: "spawn-start",
        spawnSessionId: "child-1",
        spawnExecutionId: "exec-child-1",
      }),
      ...tickPair(1, cost(1_000)),
    );

    expect(Object.keys(g.children[0] ?? {})).toEqual(["sessionId", "executionId", "settled"]);
    expect(g.ticks).toHaveLength(1);
  });

  it("does not fold a child's ticks or cost into the parent's total", () => {
    const g = graph(
      ...tickPair(1, cost(1_000)),
      ...childEvents("child-1", [
        { type: "tick-start", tickIndex: 1 },
        {
          type: "tick",
          tickIndex: 1,
          stopReason: "end_turn",
          usage: USAGE,
          durationMs: 10,
          cost: cost(9_999),
        },
      ]),
    );

    expect(g.ticks).toHaveLength(1);
    expect(g.cost).toMatchObject({ amountMicros: 1_000, ticks: 1 });
  });
});

describe("the graph's identity", () => {
  it("takes the execution id off the first event that names it", () => {
    expect(run(streamEvent({ type: "execution-start" })).read().executionId).toBe("exec-1");
  });

  it("carries the calls the run made, host dispatches included", () => {
    const g = graph(
      streamEvent({ type: "tool-call", callId: "c1", name: "search", input: {} }),
      streamEvent({ type: "tool-dispatch-start", callId: "c2", name: "audit", via: "dispatch" }),
    );

    expect(g.toolCalls.map((call) => call.callId)).toEqual(["c1", "c2"]);
  });

  it("a message with no run has no graph", () => {
    const [message] = toChatMessages([], {
      pending: [{ clientId: "c_1", content: [], metadata: undefined, order: 1, dropped: false }],
    });
    expect(executionGraph(message!)).toBeUndefined();
  });
});
