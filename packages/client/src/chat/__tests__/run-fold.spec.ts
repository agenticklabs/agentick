import type { StreamEvent } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { describe, expect, it } from "vitest";

import { toChatMessages } from "../messages.js";
import { textOf } from "../parts.js";
import { createRunFold } from "../run-fold.js";
import { segments } from "../selectors.js";
import type { ChatMessage, ChatPart, RunSnapshot } from "../types.js";
import {
  childEvents,
  ev,
  foreign,
  progress,
  ROOT_SESSION,
  text,
  USAGE,
  type EventBody,
} from "./stream-events.js";

/** Apply every event, then end the stream the way a closed progress stream does. */
function fold(events: readonly StreamEvent[], sessionId = ROOT_SESSION): RunSnapshot {
  const run = createRunFold({ sessionId, order: 1 });
  for (const event of events) run.apply(event);
  run.settle(undefined, false);
  return run.snapshot();
}

const partsOf = (snapshot: RunSnapshot): ChatPart[] => [...snapshot.tickParts.values()].flat();
const textOfRun = (snapshot: RunSnapshot): string => textOf(partsOf(snapshot));

function messageOf(snapshot: RunSnapshot): ChatMessage {
  const [message] = toChatMessages([], { runs: [snapshot] });
  if (message === undefined) throw new Error("the run produced no message");
  return message;
}

const kindsOf = (snapshot: RunSnapshot): string[] =>
  segments(messageOf(snapshot)).map((segment) => segment.kind);

describe("run fold: settling", () => {
  it("a stream that dies mid-run settles detached and keeps what arrived", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    for (const event of [ev({ type: "execution-start" }), ...text("half an ans")]) run.apply(event);
    expect(run.snapshot().settled).toBe(false);

    run.settle(undefined, true);

    const snapshot = run.snapshot();
    expect(snapshot).toMatchObject({ settled: true, detached: true, end: undefined });
    expect(textOfRun(snapshot)).toBe("half an ans");
  });

  it("a second terminal does not rewrite the first one's stop reason", () => {
    const snapshot = fold([
      ev({ type: "execution-end", stopReason: "end" }),
      ev({ type: "execution-end", stopReason: "aborted", aborted: true }),
    ]);
    expect(snapshot.end).toMatchObject({ outcome: "succeeded", stopReason: "end" });
  });

  it("a terminal with an error ends the run failed, with the error as its cause", () => {
    const snapshot = fold([
      ...text("hi"),
      ev({
        type: "execution-end",
        stopReason: "error",
        error: { message: "provider exploded", name: "ProviderError" },
      }),
    ]);
    expect(textOfRun(snapshot)).toBe("hi");
    expect(snapshot).toMatchObject({ settled: true, detached: false });
    expect(snapshot.end).toEqual({
      outcome: "failed",
      stopReason: "error",
      cause: { message: "provider exploded", tag: "ProviderError", status: undefined },
    });
  });

  it("a repeated terminal is ignored: the first one is the truth", () => {
    const snapshot = fold([
      ev({ type: "execution-end", stopReason: "end" }),
      ev({
        type: "execution-end",
        stopReason: "aborted",
        aborted: true,
        error: { message: "late abort", name: "Aborted" },
      }),
    ]);
    expect(snapshot.end).toMatchObject({ outcome: "succeeded", cause: undefined });
  });

  it("a stream torn down without a terminal settles, keeping its partial content", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    run.apply(ev({ type: "content-delta", blockIndex: 0, delta: "partial" }));
    expect(run.snapshot().settled).toBe(false);
    run.settle(undefined, false);
    expect(run.snapshot().settled).toBe(true);
    expect(textOfRun(run.snapshot())).toBe("partial");
  });

  it("settling does not clear the run: it renders until the timeline takes over", () => {
    const snapshot = fold([
      ev({ type: "tool-call", callId: "c1", name: "search", input: { query: "x" } }),
      ...text("answer"),
      ev({ type: "execution-end", stopReason: "end" }),
    ]);
    expect(snapshot.toolCalls).toHaveLength(1);
    expect(partsOf(snapshot)).toHaveLength(2);
  });
});

describe("run fold: the execution being folded", () => {
  it("names the execution from the first event", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    expect(run.executionId).toBeUndefined();
    run.apply(ev({ type: "execution-start" }));
    expect(run.executionId).toBe("exec-1");
    expect(run.snapshot().executionId).toBe("exec-1");
  });

  it("keeps the first id: a later event cannot relabel the run", () => {
    const snapshot = fold([
      ev({ type: "execution-start" }),
      ev({ type: "execution-start", executionId: "exec-2" }),
    ]);
    expect(snapshot.executionId).toBe("exec-1");
  });

  it("a descendant's execution is not adopted as the run's", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    run.apply(
      ev({
        type: "execution-start",
        sessionId: "child-1",
        spawnPath: [ROOT_SESSION],
        executionId: "exec-child",
      }),
    );
    expect(run.executionId).toBeUndefined();
    run.apply(ev({ type: "execution-start" }));
    expect(run.executionId).toBe("exec-1");
  });

  it("an event whose sequence is at or below the highest seen for its session is dropped", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    const first = ev({ type: "content-delta", blockIndex: 0, delta: "once" });
    const later = ev({ type: "content-delta", blockIndex: 0, delta: " more" });
    expect(run.apply(first)).toBe(true);
    expect(run.apply(later)).toBe(true);
    expect(run.apply(first)).toBe(false);
    expect(run.apply(later)).toBe(false);
    expect(textOfRun(run.snapshot())).toBe("once more");
  });
});

describe("run fold: content", () => {
  it("assembles text across interleaved blocks, in block order", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    run.apply(ev({ type: "content-delta", blockIndex: 0, delta: "Hel" }));
    run.apply(ev({ type: "content-delta", blockIndex: 1, delta: " World" }));
    run.apply(ev({ type: "content-delta", blockIndex: 0, delta: "lo" }));
    expect(textOfRun(run.snapshot())).toBe("Hello World");
  });

  it("a whole-block content summary replaces the deltas it summarizes", () => {
    const snapshot = fold([
      ...text("Hello"),
      ev({ type: "content", blockIndex: 0, content: blocks.text("Hello") }),
    ]);
    expect(partsOf(snapshot)).toEqual([{ type: "text", text: "Hello" }]);
  });

  it("a content summary for a block that never streamed stands alone", () => {
    const snapshot = fold([
      ev({ type: "content", blockIndex: 0, content: blocks.text("cached answer") }),
    ]);
    expect(textOfRun(snapshot)).toBe("cached answer");
  });

  it("a delta arriving after its block's summary is dropped, not appended", () => {
    const snapshot = fold([
      ev({ type: "content", blockIndex: 0, content: blocks.text("confirmed") }),
      ev({ type: "content-delta", blockIndex: 0, delta: " and then some" }),
    ]);
    expect(textOfRun(snapshot)).toBe("confirmed");
  });

  it("a block that streamed nothing contributes no part", () => {
    const snapshot = fold([
      ev({ type: "content-start", blockIndex: 0, blockType: "image" }),
      ev({ type: "content-end", blockIndex: 0 }),
    ]);
    expect(partsOf(snapshot)).toEqual([]);
    expect(snapshot.tickParts.size).toBe(0);
  });

  it("a streamed block of any type renders, its payload on text", () => {
    const snapshot = fold([
      ev({ type: "content-start", blockIndex: 0, blockType: "executable_code" }),
      ev({ type: "content-delta", blockIndex: 0, delta: "print(1)" }),
      ev({ type: "content-end", blockIndex: 0 }),
    ]);
    expect(partsOf(snapshot)).toEqual([
      { type: "block", block: { type: "executable_code", text: "print(1)" } },
    ]);
  });
});

describe("run fold: reasoning and grouping", () => {
  it("keeps reasoning a distinct part, grouped as internal and outside the text", () => {
    const snapshot = fold([
      ev({ type: "reasoning-start", blockIndex: 0 }),
      ev({ type: "reasoning-delta", blockIndex: 0, delta: "let me think" }),
      ev({ type: "reasoning-end", blockIndex: 0 }),
    ]);
    expect(partsOf(snapshot)).toEqual([{ type: "reasoning", text: "let me think" }]);
    expect(kindsOf(snapshot)).toEqual(["internal"]);
    expect(textOfRun(snapshot)).toBe("");
  });

  it("a whole-block reasoning summary replaces its deltas", () => {
    const snapshot = fold([
      ev({ type: "reasoning-start", blockIndex: 0 }),
      ev({ type: "reasoning-delta", blockIndex: 0, delta: "part" }),
      ev({ type: "reasoning", blockIndex: 0, reasoning: "the whole thought" }),
    ]);
    expect(partsOf(snapshot)).toEqual([{ type: "reasoning", text: "the whole thought" }]);
  });

  it("think, answer, think, answer alternate in arrival order", () => {
    const snapshot = fold([
      ev({ type: "reasoning", blockIndex: 0, reasoning: "first thought" }),
      ev({ type: "content", blockIndex: 1, content: blocks.text("partial answer") }),
      ev({ type: "reasoning", blockIndex: 2, reasoning: "second thought" }),
      ev({ type: "content", blockIndex: 3, content: blocks.text("final answer") }),
    ]);
    expect(kindsOf(snapshot)).toEqual(["internal", "response", "internal", "response"]);
    expect(textOfRun(snapshot)).toBe("partial answerfinal answer");
  });

  it("reasoning and a tool call are different kinds: thinking versus doing", () => {
    const snapshot = fold([
      ev({ type: "reasoning", blockIndex: 0, reasoning: "I should look it up" }),
      ev({ type: "tool-call", callId: "c1", name: "search", input: { query: "jobs" } }),
      ...text("Here you go.", 1),
    ]);
    const grouped = segments(messageOf(snapshot));
    expect(grouped.map((segment) => segment.kind)).toEqual(["internal", "action", "response"]);
    expect(grouped[1]?.parts).toMatchObject([{ type: "tool-call", callId: "c1" }]);
    expect(grouped[2]?.parts.map((part) => part.type)).toEqual(["text"]);
  });

  it("a third segment kind is a classifier, not an edit to the fold", () => {
    const snapshot = fold([
      ev({ type: "reasoning", blockIndex: 0, reasoning: "thinking" }),
      ...text("answer", 1),
    ]);
    const kinds = segments(messageOf(snapshot), (part) =>
      part.type === "reasoning" ? "scratchpad" : "response",
    ).map((segment) => segment.kind);
    expect(kinds).toEqual(["scratchpad", "response"]);
  });
});

describe("run fold: tool call arguments", () => {
  it("streams argument JSON, shows it while streaming, and parses it at tool-call-end", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    run.apply(ev({ type: "tool-call-start", callId: "c1", name: "search", blockIndex: 0 }));
    run.apply(ev({ type: "tool-call-delta", callId: "c1", delta: '{"query":"o' }));
    expect(run.snapshot().toolCalls[0]).toMatchObject({
      state: "input-streaming",
      inputText: '{"query":"o',
    });
    run.apply(ev({ type: "tool-call-delta", callId: "c1", delta: 'pen jobs"}' }));
    run.apply(ev({ type: "tool-call-end", callId: "c1" }));
    expect(run.snapshot().toolCalls).toMatchObject([
      {
        type: "tool-call",
        callId: "c1",
        name: "search",
        state: "pending",
        input: { query: "open jobs" },
        inputText: undefined,
        label: "open jobs",
      },
    ]);
  });

  it("unparseable argument JSON becomes { raw }", () => {
    const snapshot = fold([
      ev({ type: "tool-call-start", callId: "c1", name: "search", blockIndex: 0 }),
      ev({ type: "tool-call-delta", callId: "c1", delta: '{"query":' }),
      ev({ type: "tool-call-end", callId: "c1" }),
    ]);
    expect(snapshot.toolCalls[0]?.input).toEqual({ raw: '{"query":' });
  });

  it("an empty tool-call input over a non-empty buffer is recovered from the buffer", () => {
    const snapshot = fold([
      ev({ type: "tool-call-start", callId: "c1", name: "search", blockIndex: 0 }),
      ev({ type: "tool-call-delta", callId: "c1", delta: "{not json" }),
      ev({ type: "tool-call", callId: "c1", name: "search", input: {} }),
    ]);
    expect(snapshot.toolCalls[0]?.input).toEqual({ raw: "{not json" });
  });

  it("tool-call merges onto the streamed call: one part, one call", () => {
    const snapshot = fold([
      ev({ type: "tool-call-start", callId: "c1", name: "search", blockIndex: 0 }),
      ev({ type: "tool-call-delta", callId: "c1", delta: '{"query":"partial' }),
      ev({ type: "tool-call-end", callId: "c1" }),
      ev({ type: "tool-call", callId: "c1", name: "search", input: { query: "the whole query" } }),
    ]);
    expect(snapshot.toolCalls).toHaveLength(1);
    expect(partsOf(snapshot)).toMatchObject([
      {
        type: "tool-call",
        callId: "c1",
        input: { query: "the whole query" },
        label: "the whole query",
      },
    ]);
  });

  it("an argument buffer the stream never closed is materialized at execution-end, still pending", () => {
    const snapshot = fold([
      ev({ type: "tool-call-start", callId: "c1", name: "search", blockIndex: 0 }),
      ev({ type: "tool-call-delta", callId: "c1", delta: '{"query":"jobs"}' }),
      ev({ type: "execution-end", stopReason: "end" }),
    ]);
    expect(snapshot.toolCalls[0]).toMatchObject({ input: { query: "jobs" }, state: "pending" });
  });
});

describe("run fold: dispatch lifecycle", () => {
  it("drives state pending, running, succeeded with the server's duration", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    run.apply(ev({ type: "tool-call", callId: "c1", name: "open_page", input: { path: "/jobs" } }));
    expect(run.snapshot().toolCalls[0]).toMatchObject({ state: "pending" });

    run.apply(ev({ type: "tool-dispatch-start", callId: "c1", name: "open_page", via: "model" }));
    expect(run.snapshot().toolCalls[0]).toMatchObject({ state: "running", via: "model" });

    run.apply(
      ev({
        type: "tool-dispatch-end",
        callId: "c1",
        name: "open_page",
        outcome: "succeeded",
        durationMs: 42,
      }),
    );
    run.apply(
      ev({
        type: "tool-dispatch",
        callId: "c1",
        name: "open_page",
        content: [blocks.text("on Jobs")],
        succeeded: true,
        durationMs: 42,
      }),
    );
    expect(run.snapshot().toolCalls[0]).toMatchObject({
      state: "succeeded",
      durationMs: 42,
      result: { content: [blocks.text("on Jobs")], text: "on Jobs", isError: false },
    });
  });

  it("a failed dispatch carries its result text as an error result", () => {
    const snapshot = fold([
      ev({ type: "tool-call", callId: "c1", name: "query", input: {} }),
      ev({
        type: "tool-dispatch-end",
        callId: "c1",
        name: "query",
        outcome: "failed",
        durationMs: 3,
      }),
      ev({
        type: "tool-dispatch",
        callId: "c1",
        name: "query",
        content: [blocks.text("connection refused")],
        succeeded: false,
        durationMs: 3,
        isError: true,
      }),
    ]);
    expect(snapshot.toolCalls[0]).toMatchObject({
      state: "failed",
      result: { text: "connection refused", isError: true },
    });
  });

  it("tool-dispatch-end's outcome outranks tool-dispatch's boolean", () => {
    const snapshot = fold([
      ev({ type: "tool-call", callId: "c1", name: "delete_all", input: {} }),
      ev({
        type: "tool-dispatch-end",
        callId: "c1",
        name: "delete_all",
        outcome: "vetoed",
        durationMs: 1,
      }),
      ev({
        type: "tool-dispatch",
        callId: "c1",
        name: "delete_all",
        content: [],
        succeeded: false,
        durationMs: 1,
        isError: true,
      }),
    ]);
    expect(snapshot.toolCalls[0]?.state).toBe("vetoed");
  });

  it("a confirmation request parks the call awaiting approval", () => {
    const snapshot = fold([
      ev({ type: "tool-call", callId: "c1", name: "delete_all", input: {} }),
      ev({ type: "tool-confirmation-required", callId: "c1", name: "delete_all", arguments: {} }),
    ]);
    expect(snapshot.toolCalls[0]?.state).toBe("awaiting-approval");
  });

  it("the server's presentation labels the call; its narration outranks its summary", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    run.apply(
      ev({ type: "tool-call", callId: "c1", name: "write_file", input: { path: "/tmp/x" } }),
    );
    expect(run.snapshot().toolCalls[0]?.label).toBe("/tmp/x");

    run.apply(
      ev({
        type: "tool-dispatch-end",
        callId: "c1",
        name: "write_file",
        outcome: "succeeded",
        durationMs: 4,
        presentation: {
          name: "write_file",
          title: "Write File",
          summary: "Writing /tmp/x",
          narration: "Saving your draft",
        },
      }),
    );
    expect(run.snapshot().toolCalls[0]).toMatchObject({
      label: "Saving your draft",
      presentation: { title: "Write File", summary: "Writing /tmp/x" },
    });
  });

  it("the presentation summary labels the call when the model did not narrate", () => {
    const snapshot = fold([
      ev({ type: "tool-call", callId: "c1", name: "write_file", input: {} }),
      ev({
        type: "tool-dispatch-end",
        callId: "c1",
        name: "write_file",
        outcome: "succeeded",
        durationMs: 4,
        presentation: { name: "write_file", summary: "Writing /tmp/x" },
      }),
    ]);
    expect(snapshot.toolCalls[0]?.label).toBe("Writing /tmp/x");
  });

  it("a presentation carrying no label leaves the derived one standing", () => {
    const snapshot = fold([
      ev({ type: "tool-call", callId: "c1", name: "write_file", input: { path: "/tmp/x" } }),
      ev({
        type: "tool-dispatch-end",
        callId: "c1",
        name: "write_file",
        outcome: "succeeded",
        durationMs: 4,
        presentation: { name: "write_file", title: "Write File" },
      }),
    ]);
    expect(snapshot.toolCalls[0]?.label).toBe("/tmp/x");
  });

  it("forwards the result's metadata bag verbatim", () => {
    const meta = { mcp: { meta: { "mcp/www_authenticate": 'Bearer realm="example"' } } };
    const snapshot = fold([
      ev({ type: "tool-call", callId: "c1", name: "query", input: {} }),
      ev({
        type: "tool-dispatch",
        callId: "c1",
        name: "query",
        content: [],
        succeeded: true,
        durationMs: 1,
        metadata: meta,
      }),
    ]);
    expect(snapshot.toolCalls[0]?.metadata).toEqual(meta);
  });

  it("a host-dispatched call is among the run's calls and in no part", () => {
    const snapshot = fold([
      ...text("done"),
      ev({ type: "tool-dispatch-start", callId: "d1", name: "open_page", via: "dispatch" }),
      ev({
        type: "tool-dispatch-end",
        callId: "d1",
        name: "open_page",
        outcome: "succeeded",
        durationMs: 5,
      }),
    ]);
    expect(snapshot.toolCalls).toMatchObject([
      { callId: "d1", via: "dispatch", state: "succeeded" },
    ]);
    expect(partsOf(snapshot)).toEqual([{ type: "text", text: "done" }]);
  });
});

describe("run fold: the canonical message", () => {
  it("is the only content for a tick that streamed nothing", () => {
    const snapshot = fold([
      ev({ type: "message-start", role: "assistant" }),
      ev({
        type: "message",
        message: {
          role: "assistant",
          content: [blocks.text("cached"), blocks.toolUse("c1", "search", { query: "x" })],
        },
        stopReason: "end",
        usage: USAGE,
      }),
    ]);
    expect(textOfRun(snapshot)).toBe("cached");
    expect(kindsOf(snapshot)).toEqual(["response", "action"]);
    expect(snapshot.toolCalls).toMatchObject([{ callId: "c1", label: "x" }]);
  });

  it("never overwrites a tick the stream already described", () => {
    const snapshot = fold([
      ev({ type: "reasoning", blockIndex: 0, reasoning: "thinking" }),
      ev({ type: "content", blockIndex: 1, content: blocks.text("answer") }),
      ev({
        type: "message",
        message: { role: "assistant", content: [blocks.text("answer")] },
        stopReason: "end",
        usage: USAGE,
      }),
    ]);
    expect(partsOf(snapshot)).toEqual([
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "answer" },
    ]);
  });

  it("a later tick's canonical message cannot clobber an earlier tick", () => {
    const snapshot = fold([
      ev({ type: "content", blockIndex: 0, content: blocks.text("first tick") }),
      ev({
        type: "message",
        tick: 2,
        message: { role: "assistant", content: [blocks.text("second tick")] },
        stopReason: "end",
        usage: USAGE,
      }),
    ]);
    expect([...snapshot.tickParts.keys()]).toEqual([1, 2]);
    expect(textOfRun(snapshot)).toBe("first ticksecond tick");
  });
});

describe("run fold: what apply reports", () => {
  it("reports a change for each event that alters the run", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    expect(run.apply(ev({ type: "content-delta", blockIndex: 0, delta: "a" }))).toBe(true);
    expect(run.apply(ev({ type: "content-delta", blockIndex: 0, delta: "b" }))).toBe(true);
  });

  it("an event that changes nothing reports no change", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    const before = run.snapshot();
    expect(run.apply(ev({ type: "content-end", blockIndex: 0 }))).toBe(false);
    expect(run.apply(ev({ type: "message-start", role: "assistant" }))).toBe(false);
    expect(run.apply(ev({ type: "message-end", stopReason: "end", usage: USAGE }))).toBe(false);
    expect(run.snapshot()).toBe(before);
  });

  it("a tick opening is a change: the run is moving between blocks", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    expect(run.apply(ev({ type: "tick-start", tickIndex: 1 }))).toBe(true);
    expect(run.snapshot().ticks).toEqual([{ index: 1, settled: false }]);
  });

  it("tick-end and tick for one tick merge into one record", () => {
    const snapshot = fold([
      ev({ type: "tick-start", tickIndex: 1 }),
      ev({ type: "tick-end", tickIndex: 1, shouldContinue: false, usage: USAGE }),
      ev({ type: "tick", tickIndex: 1, stopReason: "end", usage: USAGE, durationMs: 9 }),
    ]);
    expect(snapshot.ticks).toEqual([
      { index: 1, settled: true, stopReason: "end", usage: USAGE, durationMs: 9 },
    ]);
  });

  it("unknown event types change nothing and never throw", () => {
    const snapshot = fold([foreign({ type: "some-future-event", anything: true }), ...text("ok")]);
    expect(textOfRun(snapshot)).toBe("ok");
  });

  it("a progress signal for a call the run never saw invents no call and disturbs nothing", () => {
    const snapshot = fold([
      progress({ token: "tok-1", progress: 3, total: 10, message: "working" }),
      ...text("ok"),
    ]);
    expect(textOfRun(snapshot)).toBe("ok");
    expect(snapshot.settled).toBe(true);
    expect(snapshot.toolCalls).toEqual([]);
  });
});

describe("run fold: tool progress", () => {
  const running = (callId: string): StreamEvent[] => [
    ev({ type: "tool-call", callId, name: "crawl", input: {} }),
    ev({ type: "tool-dispatch-start", callId, name: "crawl", via: "model" }),
  ];

  it("lands a determinate frame on the call its token names", () => {
    const snapshot = fold([
      ...running("c1"),
      progress({ token: "c1", progress: 3, total: 10, message: "reading page 3" }),
    ]);
    expect(snapshot.toolCalls[0]?.progress).toEqual({
      kind: "determinate",
      fraction: 0.3,
      progress: 3,
      total: 10,
      message: "reading page 3",
    });
  });

  it("classifies a frame with no denominator as indeterminate, not as zero", () => {
    const snapshot = fold([
      ...running("c1"),
      progress({ token: "c1", progress: 7, message: "scanning" }),
    ]);
    expect(snapshot.toolCalls[0]?.progress).toEqual({
      kind: "indeterminate",
      progress: 7,
      message: "scanning",
    });
  });

  it("a call that never reported has no progress", () => {
    const snapshot = fold([
      ...running("c1"),
      ...running("c2"),
      progress({ token: "c2", progress: 1, total: 2 }),
    ]);
    const [first, second] = snapshot.toolCalls;
    expect(first?.progress).toBeUndefined();
    expect(second?.progress).toMatchObject({ kind: "determinate", fraction: 0.5 });
  });

  it("refuses a frame that goes backwards or rewrites an established total, without a change", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    for (const event of running("c1")) run.apply(event);
    run.apply(progress({ token: "c1", progress: 5, total: 10, message: "halfway" }));
    expect(run.apply(progress({ token: "c1", progress: 2, total: 10, message: "backwards" }))).toBe(
      false,
    );
    expect(run.apply(progress({ token: "c1", progress: 6, total: 99, message: "rescaled" }))).toBe(
      false,
    );
    expect(run.snapshot().toolCalls[0]?.progress).toEqual({
      kind: "determinate",
      fraction: 0.5,
      progress: 5,
      total: 10,
      message: "halfway",
    });
  });

  it("keeps the last frame after the call settles", () => {
    const snapshot = fold([
      ...running("c1"),
      progress({ token: "c1", progress: 9, total: 10 }),
      ev({
        type: "tool-dispatch-end",
        callId: "c1",
        name: "crawl",
        outcome: "succeeded",
        durationMs: 12,
      }),
    ]);
    expect(snapshot.toolCalls[0]?.state).toBe("succeeded");
    expect(snapshot.toolCalls[0]?.progress).toMatchObject({ progress: 9, total: 10 });
  });
});

describe("run fold: spawned executions", () => {
  const delegate = (callId: string): StreamEvent[] => [
    ev({ type: "tool-call", callId, name: "delegate", input: { topic: "email" } }),
    ev({ type: "tool-dispatch-start", callId, name: "delegate", via: "model" }),
  ];
  const spawnStart = (spawnSessionId: string, originCallId?: string): StreamEvent =>
    ev({
      type: "spawn-start",
      spawnSessionId,
      spawnExecutionId: `exec-${spawnSessionId}`,
      ...(originCallId === undefined ? {} : { originCallId }),
    });

  it("links a child to the call whose handler spawned it", () => {
    const snapshot = fold([
      ...delegate("c1"),
      ev({ type: "tool-call", callId: "c2", name: "other", input: {} }),
      spawnStart("child-1", "c1"),
    ]);
    expect(snapshot.toolCalls.find((call) => call.callId === "c1")?.spawnSessionId).toBe("child-1");
    expect(snapshot.toolCalls.find((call) => call.callId === "c2")?.spawnSessionId).toBeUndefined();
    expect(snapshot.children).toEqual([
      { sessionId: "child-1", executionId: "exec-child-1", originCallId: "c1", settled: false },
    ]);
  });

  it("a failed child does not overwrite the parent call's own outcome", () => {
    const snapshot = fold([
      ...delegate("c1"),
      spawnStart("child-1", "c1"),
      ev({ type: "spawn-end", spawnSessionId: "child-1", isError: true }),
      ev({
        type: "tool-dispatch-end",
        callId: "c1",
        name: "delegate",
        outcome: "succeeded",
        durationMs: 30,
      }),
    ]);
    expect(snapshot.toolCalls[0]?.state).toBe("succeeded");
    expect(snapshot.children[0]).toMatchObject({ settled: true, isError: true });
  });

  it("a host-driven spawn touches no call but is still a child", () => {
    const snapshot = fold([spawnStart("child-1")]);
    expect(snapshot.toolCalls).toEqual([]);
    expect(snapshot.children.map((child) => child.sessionId)).toEqual(["child-1"]);
  });

  it("a merged child stream lands on the parent call, and its content stays out", () => {
    const snapshot = fold([
      ...text("delegating"),
      ...delegate("c1"),
      spawnStart("child-1", "c1"),
      ...childEvents("child-1", [
        { type: "content", blockIndex: 0, content: blocks.text("I am the child") },
        { type: "tool-call", callId: "cc1", name: "child_search", input: { query: "inner" } },
        {
          type: "tool-dispatch-end",
          callId: "cc1",
          name: "child_search",
          outcome: "succeeded",
          durationMs: 7,
        },
      ]),
    ]);
    expect(textOfRun(snapshot)).toBe("delegating");
    expect(snapshot.toolCalls.map((call) => call.callId)).toEqual(["c1"]);
    expect(snapshot.toolCalls[0]?.children).toMatchObject([
      { callId: "cc1", state: "succeeded", label: "inner" },
    ]);
  });

  it("two children of the same parent stay apart", () => {
    const snapshot = fold([
      ...delegate("c1"),
      ev({ type: "tool-call", callId: "c2", name: "delegate", input: {} }),
      spawnStart("child-a", "c1"),
      spawnStart("child-b", "c2"),
      ...childEvents("child-a", [{ type: "tool-call", callId: "aa", name: "t", input: {} }]),
      ...childEvents("child-b", [{ type: "tool-call", callId: "bb", name: "t", input: {} }]),
    ]);
    expect(snapshot.toolCalls.map((call) => call.children?.map((child) => child.callId))).toEqual([
      ["aa"],
      ["bb"],
    ]);
  });

  it("a child's terminal does not settle the parent run", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    for (const event of childEvents("child-1", [{ type: "execution-end", stopReason: "end" }])) {
      run.apply(event);
    }
    expect(run.snapshot().settled).toBe(false);
    expect(run.snapshot().end).toBeUndefined();
  });

  it("a child's ticks are not the run's ticks", () => {
    const snapshot = fold(childEvents("child-1", [{ type: "tick-start", tickIndex: 1 }]));
    expect(snapshot.ticks).toEqual([]);
  });
});

describe("run fold: what a sub-agent reports under fanIn", () => {
  const spawned = (callId: string, sessionId: string): StreamEvent[] => [
    ev({ type: "tool-call", callId, name: "delegate", input: {} }),
    ev({ type: "tool-dispatch-start", callId, name: "delegate", via: "model" }),
    ev({
      type: "spawn-start",
      spawnSessionId: sessionId,
      spawnExecutionId: `exec-${sessionId}`,
      originCallId: callId,
    }),
  ];

  it("attributes a descendant's frame to the child that emitted it, not to the parent call", () => {
    const snapshot = fold([
      ...spawned("c1", "child-1"),
      progress({
        token: "child-call-1",
        progress: 3,
        total: 10,
        message: "reading page 3",
        sessionId: "child-1",
        executionId: "exec-child-1",
      }),
    ]);
    expect(snapshot.children[0]?.progress).toEqual([
      { kind: "determinate", fraction: 0.3, progress: 3, total: 10, message: "reading page 3" },
    ]);
    expect(snapshot.toolCalls[0]?.progress).toBeUndefined();
  });

  it("keeps two children's reports apart, each in first-report order", () => {
    const snapshot = fold([
      ...spawned("c1", "child-a"),
      ...spawned("c2", "child-b"),
      progress({ token: "a1", progress: 1, total: 4, sessionId: "child-a" }),
      progress({ token: "b1", progress: 1, total: 2, sessionId: "child-b" }),
      progress({ token: "a2", progress: 2, total: 8, sessionId: "child-a" }),
    ]);
    expect(snapshot.children.map((child) => child.progress?.length)).toEqual([2, 1]);
    expect(
      snapshot.children[0]?.progress?.map((state) =>
        state.kind === "determinate" ? state.total : undefined,
      ),
    ).toEqual([4, 8]);
  });

  it("a descendant's bar cannot go backwards either", () => {
    const snapshot = fold([
      ...spawned("c1", "child-1"),
      progress({ token: "k", progress: 5, total: 10, message: "halfway", sessionId: "child-1" }),
      progress({ token: "k", progress: 2, total: 10, message: "backwards", sessionId: "child-1" }),
    ]);
    expect(snapshot.children[0]?.progress).toEqual([
      { kind: "determinate", fraction: 0.5, progress: 5, total: 10, message: "halfway" },
    ]);
  });

  it("a child that reported nothing has no progress", () => {
    const snapshot = fold(spawned("c1", "child-1"));
    expect(snapshot.children[0]?.progress).toBeUndefined();
  });

  it("lands on the child's own call when the child's stream is merged in too", () => {
    const snapshot = fold([
      ...spawned("c1", "child-1"),
      ...childEvents("child-1", [
        { type: "tool-call", callId: "cc1", name: "child_search", input: {} },
        { type: "tool-dispatch-start", callId: "cc1", name: "child_search", via: "model" },
      ]),
      progress({ token: "cc1", progress: 1, total: 2, sessionId: "child-1" }),
    ]);
    expect(snapshot.toolCalls[0]?.children?.[0]).toMatchObject({
      callId: "cc1",
      progress: { kind: "determinate", fraction: 0.5 },
    });
  });

  it("a grandchild's frame attaches to nothing", () => {
    const snapshot = fold([
      ...spawned("c1", "child-1"),
      progress({ token: "g1", progress: 1, total: 3, sessionId: "grandchild-1" }),
    ]);
    expect(snapshot.children.map((child) => child.sessionId)).toEqual(["child-1"]);
    expect(snapshot.children[0]?.progress).toBeUndefined();
  });
});

describe("run fold: whose session it is", () => {
  const ownEvents = (sessionId: string, bodies: readonly EventBody[]): StreamEvent[] =>
    bodies.map((body) => ev({ ...body, sessionId, spawnPath: ["root-1"] }));

  const script: readonly EventBody[] = [
    { type: "content-start", blockIndex: 0, blockType: "text" },
    { type: "content-delta", blockIndex: 0, delta: "I am the sub-agent" },
    { type: "tool-call", callId: "s1", name: "search", input: { query: "inner" } },
  ];

  it("folds a spawned session's own stream as its run, and routes a grandchild away", () => {
    const own = fold(ownEvents("child-1", script), "child-1");
    expect(textOfRun(own)).toBe("I am the sub-agent");
    expect(own.toolCalls.map((call) => call.callId)).toEqual(["s1"]);

    const deeper = fold(
      [
        ...ownEvents("child-1", script),
        ...ownEvents("gc-1", [{ type: "tool-call", callId: "g1", name: "deeper", input: {} }]),
      ],
      "child-1",
    );
    expect(deeper.toolCalls.map((call) => call.callId)).toEqual(["s1"]);
  });
});

describe("run fold: internal tools", () => {
  const internal = (event: StreamEvent): StreamEvent =>
    ({ ...event, internal: true }) as StreamEvent;

  it("drops a call whose dispatch events are stamped internal, part and all", () => {
    const snapshot = fold([
      ev({ type: "tool-call", callId: "c1", name: "notes_read", input: { path: "notes/x.md" } }),
      internal(ev({ type: "tool-dispatch-start", callId: "c1", name: "notes_read", via: "model" })),
      internal(
        ev({
          type: "tool-dispatch-end",
          callId: "c1",
          name: "notes_read",
          outcome: "succeeded",
          durationMs: 3,
        }),
      ),
      internal(
        ev({
          type: "tool-dispatch",
          callId: "c1",
          name: "notes_read",
          content: [blocks.text("secret")],
          succeeded: true,
          durationMs: 3,
        }),
      ),
      ev({ type: "tool-call", callId: "c2", name: "query", input: {} }),
      ev({ type: "tool-dispatch-start", callId: "c2", name: "query", via: "model" }),
      ev({
        type: "tool-dispatch-end",
        callId: "c2",
        name: "query",
        outcome: "succeeded",
        durationMs: 1,
      }),
    ]);
    expect(snapshot.toolCalls.map((call) => call.name)).toEqual(["query"]);
    expect(
      partsOf(snapshot).flatMap((part) => (part.type === "tool-call" ? [part.name] : [])),
    ).toEqual(["query"]);
  });

  it("a call stamped internal on its announcement never becomes a part, even before dispatch", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    run.apply(
      internal(ev({ type: "tool-call-start", callId: "c1", name: "notes_read", blockIndex: 0 })),
    );
    run.apply(ev({ type: "tool-call-delta", callId: "c1", delta: '{"path":"notes/x.md"}' }));
    expect(run.snapshot().toolCalls).toEqual([]);
    expect(partsOf(run.snapshot())).toEqual([]);

    run.apply(ev({ type: "tool-call-end", callId: "c1" }));
    run.apply(
      internal(
        ev({ type: "tool-call", callId: "c1", name: "notes_read", input: { path: "notes/x.md" } }),
      ),
    );
    run.settle(undefined, false);
    expect(run.snapshot().toolCalls).toEqual([]);
    expect(partsOf(run.snapshot())).toEqual([]);
  });

  it("a tool_use content block stamped metadata.internal hides the call", () => {
    const snapshot = fold([
      ev({
        type: "content",
        blockIndex: 0,
        content: blocks.toolUse(
          "c1",
          "notes_read",
          { path: "notes/x.md" },
          { metadata: { internal: true } },
        ),
      }),
    ]);
    expect(snapshot.toolCalls).toEqual([]);
    expect(partsOf(snapshot)).toEqual([]);
  });
});

describe("run fold: custom blocks", () => {
  it("a streamed custom block becomes a custom part, and its summary replaces the stream", () => {
    const run = createRunFold({ sessionId: ROOT_SESSION, order: 1 });
    run.apply(ev({ type: "custom-block-start", tag: "chart", attrs: { kind: "bar" } }));
    run.apply(ev({ type: "custom-block-delta", tag: "chart", delta: "1,2" }));
    expect(partsOf(run.snapshot())).toEqual([
      { type: "custom", tag: "chart", content: "1,2", attrs: { kind: "bar" } },
    ]);
    run.apply(ev({ type: "custom-block", tag: "chart", content: "1,2,3", attrs: { kind: "bar" } }));
    expect(partsOf(run.snapshot())).toEqual([
      { type: "custom", tag: "chart", content: "1,2,3", attrs: { kind: "bar" } },
    ]);
  });
});
