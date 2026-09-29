import type { ContentBlock, TimelineEntry } from "@agentick/spec";
import { reasoning, text, toolResult } from "@agentick/spec/blocks";
import type { ClientToolCallHandle } from "@agentick/tool-executor/client";
import { describe, expect, it, vi } from "vitest";

import { toChatMessages } from "../messages.js";
import { segments } from "../selectors.js";
import type { ChatMessage, PendingMessage, ToolCallPart } from "../types.js";
import {
  boundary,
  confirmationAsk,
  entry,
  liveRun,
  result,
  streamEvent,
  streamedText,
  tickEntry,
  toolUse,
} from "./entries.js";

const roles = (messages: readonly ChatMessage[]): string[] => messages.map((m) => m.role);
const keys = (messages: readonly ChatMessage[]): string[] => messages.map((m) => m.key);
const calls = (message: ChatMessage | undefined): ToolCallPart[] =>
  (message?.parts ?? []).filter((part): part is ToolCallPart => part.type === "tool-call");
const idOf = (e: TimelineEntry): string => (e.kind === "message" ? e.message.id : "");

const pending = (clientId: string, value: string, order = 1): PendingMessage => ({
  clientId,
  content: [text(value)],
  metadata: undefined,
  order,
  dropped: false,
});

describe("what renders", () => {
  it("a user message and an assistant answer become two messages", () => {
    const messages = toChatMessages([
      entry({ role: "user", content: [text("hi")] }),
      entry({ role: "assistant", content: [text("hello")] }),
    ]);

    expect(roles(messages)).toEqual(["user", "assistant"]);
    expect(messages[1]?.parts).toEqual([{ type: "text", text: "hello" }]);
    expect(messages[1]?.text).toBe("hello");
  });

  it("an assistant tick keeps its parts in order — thinking, call, answer", () => {
    const [message] = toChatMessages([
      entry({
        role: "assistant",
        content: [
          reasoning("let me look"),
          toolUse("c1", "navigate_to", { state: "jobs" }),
          text("You are on Jobs."),
        ],
      }),
    ]);

    expect(message?.parts.map((part) => part.type)).toEqual(["reasoning", "tool-call", "text"]);
    const grouped = segments(message!);
    expect(grouped.map((segment) => segment.kind)).toEqual(["internal", "action", "response"]);
    expect(new Set(grouped.map((segment) => segment.key)).size).toBe(3);
  });

  it("one run folds the ticks of one execution, so its calls group across entries", () => {
    const messages = toChatMessages([
      entry({ role: "user", content: [text("what is my schedule?")] }),
      tickEntry("e1", 1, [toolUse("c1", "resource_read")]),
      result("c1", "resource_read", [text("Mike Mock")]),
      tickEntry("e1", 2, [toolUse("c2", "records_query")]),
      result("c2", "records_query", [text("no allocations")]),
      tickEntry("e1", 3, [text("You have no allocations today.")]),
    ]);

    expect(roles(messages)).toEqual(["user", "assistant"]);
    expect(messages[1]?.key).toBe("e1#1");
    const grouped = segments(messages[1]!);
    expect(grouped.map((segment) => segment.kind)).toEqual(["action", "response"]);
    expect(calls(messages[1]).map((call) => call.callId)).toEqual(["c1", "c2"]);
    expect(messages[1]?.run?.ticks.map((tick) => tick.index)).toEqual([1, 2, 3]);
  });

  it("a boundary ends the run — the next execution never merges into it", () => {
    const messages = toChatMessages([
      tickEntry("e1", 1, [toolUse("c1", "a_tool")]),
      boundary("e1", "succeeded"),
      tickEntry("e2", 1, [toolUse("c2", "a_tool")]),
    ]);

    expect(keys(messages)).toEqual(["e1#1", "e2#1"]);
    expect(messages[0]?.run?.end?.outcome).toBe("succeeded");
    expect(messages[1]?.run?.end).toBeUndefined();
  });

  it("entries that carry no executionId never merge", () => {
    const first = entry({ role: "assistant", content: [toolUse("c1", "a_tool")] });
    const second = entry({ role: "assistant", content: [toolUse("c2", "a_tool")] });
    const messages = toChatMessages([first, second]);

    expect(keys(messages)).toEqual([idOf(first), idOf(second)]);
    expect(calls(messages[0]).map((call) => call.callId)).toEqual(["c1"]);
    expect(calls(messages[1]).map((call) => call.callId)).toEqual(["c2"]);
  });

  it("entries the chat does not render contribute nothing, and never throw", () => {
    const messages = toChatMessages([
      entry({ role: "system", content: [text("you are an assistant")] }),
      tickEntry("e1", 1, [text("hello")]),
      boundary("e1", "succeeded"),
    ]);

    expect(roles(messages)).toEqual(["assistant"]);
  });

  it("`include` decides which committed entries become messages", () => {
    const messages = toChatMessages(
      [
        entry({ role: "system", content: [text("you are an assistant")] }),
        entry({ role: "assistant", content: [text("hello")] }),
      ],
      undefined,
      { include: () => true },
    );

    expect(roles(messages)).toEqual(["system", "assistant"]);
  });
});

describe("an event is projected, never interpreted", () => {
  const compaction: ContentBlock = {
    type: "system_event",
    event: "compaction",
    source: "timeline",
    data: { summary: "we discussed retainage", entriesBefore: 51, entriesAfter: 10 },
  };

  it("an event message carries its blocks verbatim", () => {
    const record = entry({ role: "event", content: [compaction] });
    const [message] = toChatMessages([record]);

    expect(message?.role).toBe("event");
    expect(message?.parts).toEqual([{ type: "block", block: compaction }]);
    expect(message?.ts).toBe(record.kind === "message" ? record.message.ts : undefined);
    expect(message?.key).toBe(idOf(record));
  });

  it("a system message contributes nothing", () => {
    expect(toChatMessages([entry({ role: "system", content: [text("sys")] })])).toEqual([]);
  });

  it("lands in the order it happened, not after the run it interrupted", () => {
    const messages = toChatMessages([
      entry({ role: "assistant", content: [text("hello")] }),
      entry({ role: "event", content: [compaction] }),
      entry({ role: "user", content: [text("hi again")] }),
    ]);

    expect(roles(messages)).toEqual(["assistant", "event", "user"]);
  });
});

describe("a turn that produced no answer ends its run", () => {
  it("a failed turn becomes a part-less assistant message carrying the end", () => {
    const messages = toChatMessages([
      entry({ role: "user", content: [text("hi")] }),
      boundary("e1", "failed", {
        kind: "failed",
        error: { _tag: "ProviderRejected", message: "API key not valid" },
      }),
    ]);

    expect(roles(messages)).toEqual(["user", "assistant"]);
    expect(messages[1]?.parts).toEqual([]);
    expect(messages[1]?.run?.end).toEqual({
      outcome: "failed",
      stopReason: undefined,
      cause: { message: "API key not valid", tag: "ProviderRejected", status: undefined },
    });
  });

  it('`visibility: "log"` does not hide it — that flag is about the model', () => {
    const [only] = toChatMessages([boundary("e1", "failed")]);
    expect(only?.run?.end?.outcome).toBe("failed");
  });

  it("an aborted turn is shown too", () => {
    const [only] = toChatMessages([boundary("e1", "aborted")]);
    expect(only?.run?.end?.outcome).toBe("aborted");
  });

  it("a vetoed turn keeps its outcome and the guard's reason, with no tag", () => {
    const [only] = toChatMessages([
      boundary("e1", "vetoed", { kind: "vetoed", reason: "monthly budget exhausted" }),
    ]);
    expect(only?.run?.end).toEqual({
      outcome: "vetoed",
      stopReason: undefined,
      cause: { message: "monthly budget exhausted", tag: undefined, status: undefined },
    });
  });

  it("the provider status reaches the end — it decides whether retry is offered", () => {
    const [only] = toChatMessages([
      boundary("e1", "failed", {
        kind: "failed",
        error: { _tag: "ProviderRejected", message: "fileUri must be…", status: 400 },
      }),
    ]);
    expect(only?.run?.end?.cause?.status).toBe(400);
    expect(only?.run?.end?.cause?.tag).toBe("ProviderRejected");
  });

  it("an error with no status leaves it undefined rather than guessing one", () => {
    const [only] = toChatMessages([
      boundary("e1", "failed", {
        kind: "failed",
        error: { _tag: "StreamFailed", message: "socket hang up" },
      }),
    ]);
    expect(only?.run?.end?.cause?.status).toBeUndefined();
  });

  it("a veto with no reason still shows — the outcome alone is the fact", () => {
    const [only] = toChatMessages([boundary("e1", "vetoed", { kind: "vetoed" })]);
    expect(only?.run?.end?.outcome).toBe("vetoed");
    expect(only?.run?.end?.cause?.message).toBeUndefined();
  });

  it("a succeeded turn adds no message — the assistant's words are the record", () => {
    const messages = toChatMessages([
      tickEntry("e1", 1, [text("hello")]),
      boundary("e1", "succeeded"),
    ]);
    expect(roles(messages)).toEqual(["assistant"]);
    expect(messages[0]?.run?.end?.outcome).toBe("succeeded");
  });

  it("an answered execution adds no part-less message, even when its entries carry no tick index", () => {
    const messages = toChatMessages([
      entry({ role: "assistant", content: [text("hello")], metadata: { executionId: "e1" } }),
      boundary("e1", "succeeded"),
    ]);
    expect(roles(messages)).toEqual(["assistant"]);
  });

  it("a failure with no recorded cause still shows", () => {
    const [only] = toChatMessages([boundary("e1", "failed")]);
    expect(only?.run?.end).toEqual({ outcome: "failed", stopReason: undefined, cause: undefined });
  });

  it("the stop reason on the boundary reaches the end", () => {
    const record: TimelineEntry = {
      kind: "boundary",
      boundary: { executionId: "e1", outcome: "succeeded", stopReason: "max_ticks" },
      ts: 1,
    };
    const [only] = toChatMessages([tickEntry("e1", 1, [text("partial")]), record]);
    expect(only?.run?.end?.stopReason).toBe("max_ticks");
  });

  it("T-K3 a boundary for an execution with no assistant entry yields a part-less message with its end", () => {
    const entries = [boundary("e1", "failed")];
    const [only] = toChatMessages(entries);

    expect(only).toMatchObject({ key: "e1#0", role: "assistant", parts: [], status: "committed" });
    expect(only?.run?.end?.outcome).toBe("failed");
    expect(toChatMessages(entries)[0]?.key).toBe(only?.key);
  });

  it("each failed turn gets its own message, interleaved in order", () => {
    const messages = toChatMessages([
      entry({ role: "user", content: [text("hi")] }),
      boundary("e1", "failed"),
      entry({ role: "user", content: [text("ok great response")] }),
      boundary("e2", "failed"),
      entry({ role: "user", content: [text("you there?")] }),
      boundary("e3", "failed"),
    ]);

    expect(roles(messages)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(messages.filter((m) => m.run !== undefined).map((m) => m.executionId)).toEqual([
      "e1",
      "e2",
      "e3",
    ]);
  });

  it("a boundary closes the execution's last run even when a steered message followed it", () => {
    const messages = toChatMessages([
      tickEntry("e1", 1, [text("first")]),
      entry({ role: "user", content: [text("more")], metadata: { executionId: "e1" } }),
      boundary("e1", "aborted"),
    ]);

    expect(roles(messages)).toEqual(["assistant", "user"]);
    expect(messages[0]?.run?.end?.outcome).toBe("aborted");
  });
});

describe("R1 results fold onto calls", () => {
  it("a `tool` entry never becomes a message; it settles the call", () => {
    const messages = toChatMessages([
      entry({ role: "assistant", content: [toolUse("c1", "search", { query: "retry config" })] }),
      result("c1", "search", [text("3 matches")]),
      entry({ role: "assistant", content: [text("Found three.")] }),
    ]);

    expect(roles(messages)).toEqual(["assistant", "assistant"]);
    expect(calls(messages[0])).toMatchObject([
      {
        callId: "c1",
        name: "search",
        state: "succeeded",
        label: "retry config",
        result: { text: "3 matches", isError: false },
      },
    ]);
  });

  it("an errored result reads `failed` and carries its text", () => {
    const [message] = toChatMessages([
      entry({ role: "assistant", content: [toolUse("c1", "search")] }),
      result("c1", "search", [text("index unavailable")], true),
    ]);

    expect(calls(message)[0]).toMatchObject({
      state: "failed",
      result: { text: "index unavailable", isError: true },
    });
  });

  it("a call whose result never landed reads `aborted` once nothing can still answer it", () => {
    const [message] = toChatMessages([
      entry({ role: "assistant", content: [toolUse("c1", "search")] }),
    ]);
    expect(calls(message)[0]?.state).toBe("aborted");
  });

  it("T-K2 a committed call with no result is pending while its execution is open and aborted after the boundary", () => {
    const open = [
      entry({ role: "user", content: [text("go")], metadata: { executionId: "e1" } }),
      tickEntry("e1", 1, [toolUse("c1", "search")]),
    ];

    expect(calls(toChatMessages(open)[1])[0]?.state).toBe("pending");
    expect(calls(toChatMessages([...open, boundary("e1", "aborted")])[1])[0]?.state).toBe(
      "aborted",
    );
  });

  it("while the execution is open, a committed call reads the live run's state", () => {
    const entries = [tickEntry("exec-1", 1, [toolUse("c1", "search", { query: "roof" })])];
    const run = liveRun([
      streamEvent({ type: "tool-call", callId: "c1", name: "search", input: { query: "roof" } }),
      streamEvent({ type: "tool-dispatch-start", callId: "c1", name: "search", via: "model" }),
    ]);

    expect(calls(toChatMessages(entries, { runs: [run] })[0])[0]?.state).toBe("running");
  });

  it("a provider-side result block on the assistant entry folds the same way", () => {
    const messages = toChatMessages([
      entry({
        role: "assistant",
        content: [toolUse("c1", "web_search"), toolResult("c1", "web_search", [text("done")])],
      }),
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.parts.map((part) => part.type)).toEqual(["tool-call"]);
    expect(calls(messages[0])[0]).toMatchObject({ state: "succeeded", result: { text: "done" } });
  });
});

describe("internal tools", () => {
  it("an internal tool's call never renders: the result entry's visibility marks it", () => {
    const messages = toChatMessages([
      entry({
        role: "assistant",
        content: [toolUse("c1", "knowledge_read", { path: "notes/x.md" }), toolUse("c2", "query")],
      }),
      { ...result("c1", "knowledge_read", [text("notes")]), visibility: "internal" },
      result("c2", "query", [text("3 rows")]),
      entry({ role: "assistant", content: [text("Done.")] }),
    ]);

    expect(messages.flatMap(calls).map((call) => call.name)).toEqual(["query"]);
  });

  it("a tool_use block stamped metadata.internal hides the call before its result lands", () => {
    const messages = toChatMessages([
      entry({
        role: "assistant",
        content: [
          text("checking"),
          { ...toolUse("c1", "knowledge_read"), metadata: { internal: true } },
        ],
      }),
    ]);

    expect(messages.flatMap(calls)).toEqual([]);
    expect(messages[0]?.parts.map((part) => part.type)).toEqual(["text"]);
  });
});

describe("R2 optimistic messages dedupe by clientId", () => {
  it("a pending message and its commit render once, under the pending key", () => {
    const before = toChatMessages([], { pending: [pending("c_1", "go to jobs")] });
    const commit = entry({
      role: "user",
      content: [text("go to jobs")],
      metadata: { clientId: "c_1", executionId: "e1" },
    });
    const after = toChatMessages([commit], { pending: [pending("c_1", "go to jobs")] });

    expect(before.map((m) => [m.key, m.status])).toEqual([["c_1", "pending"]]);
    expect(after.map((m) => [m.key, m.status])).toEqual([["c_1", "committed"]]);
    expect(after[0]?.entries).toEqual([commit]);
  });

  it("the pending message alone renders, after everything committed", () => {
    const messages = toChatMessages([entry({ role: "assistant", content: [text("earlier")] })], {
      pending: [pending("c_1", "go to jobs")],
    });

    expect(messages.map((m) => [m.role, m.status])).toEqual([
      ["assistant", "committed"],
      ["user", "pending"],
    ]);
    expect(messages[1]?.clientId).toBe("c_1");
  });

  it("a dropped pending message still renders, marked dropped", () => {
    const messages = toChatMessages([], { pending: [{ ...pending("c_1", "x"), dropped: true }] });
    expect(messages[0]?.status).toBe("dropped");
  });

  it("T-K4 a steer splits one execution into two runs with distinct keys", () => {
    const messages = toChatMessages(
      [
        entry({
          role: "user",
          content: [text("one")],
          metadata: { clientId: "c1", executionId: "e1" },
        }),
        tickEntry("e1", 1, [text("first")]),
        entry({
          role: "user",
          content: [text("two")],
          metadata: { clientId: "c2", executionId: "e1" },
        }),
        tickEntry("e1", 2, [text("second")]),
      ],
      { pending: [pending("c2", "two", 3)] },
    );

    expect(messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      "user:one",
      "assistant:first",
      "user:two",
      "assistant:second",
    ]);
    expect(keys(messages)).toEqual(["c1", "e1#1", "c2", "e1#2"]);
  });

  it("entries without a clientId are never deduped against each other", () => {
    const messages = toChatMessages([
      entry({ role: "user", content: [text("again")] }),
      entry({ role: "user", content: [text("again")] }),
    ]);
    expect(messages).toHaveLength(2);
  });
});

describe("R3 the stream yields to the timeline per tick", () => {
  const user = entry({
    role: "user",
    content: [text("go to jobs")],
    metadata: { executionId: "exec-1" },
  });

  it("with no run, the timeline is the whole conversation", () => {
    const messages = toChatMessages([user, tickEntry("exec-1", 1, [text("You are on Jobs.")])]);
    expect(roles(messages)).toEqual(["user", "assistant"]);
    expect(messages[1]?.status).toBe("committed");
  });

  it("an uncommitted streamed tick renders after its execution's user message", () => {
    const run = liveRun(streamedText("You are on Jo"));
    const messages = toChatMessages([user], { runs: [run] });

    expect(messages.map((m) => [m.key, m.status, m.text])).toEqual([
      [user.kind === "message" ? user.message.id : "", "committed", "go to jobs"],
      ["exec-1#1", "streaming", "You are on Jo"],
    ]);
  });

  it("the user's own message survives while the run has no part yet", () => {
    const run = liveRun([streamEvent({ type: "execution-start" })]);
    expect(roles(toChatMessages([user], { runs: [run] }))).toEqual(["user"]);
  });

  it("T-K1 a committed tick replaces the streamed tick in place, and later ticks keep streaming inside the same message", () => {
    const events = [...streamedText("tick one", 1), ...streamedText("tick two", 2)];
    const run = liveRun(events);
    const streaming = toChatMessages([user], { runs: [run] });
    const handedOff = toChatMessages([user, tickEntry("exec-1", 1, [text("tick one")])], {
      runs: [run],
    });

    expect(keys(streaming)).toEqual(keys(handedOff));
    expect(streaming[1]?.text).toBe("tick onetick two");
    expect(handedOff[1]).toMatchObject({
      key: "exec-1#1",
      status: "streaming",
      text: "tick onetick two",
    });
    expect(handedOff[1]?.entries).toHaveLength(1);
    expect(handedOff).toHaveLength(2);
  });

  it("a boundary settles the hand-off: the stream stops rendering", () => {
    const run = liveRun([
      ...streamedText("You are on Jobs."),
      streamEvent({ type: "execution-end", stopReason: "end" }),
    ]);
    const messages = toChatMessages(
      [user, tickEntry("exec-1", 1, [text("You are on Jobs.")]), boundary("exec-1", "succeeded")],
      { runs: [run] },
    );

    expect(messages.map((m) => [m.key, m.status])).toEqual([
      [idOf(user), "committed"],
      ["exec-1#1", "committed"],
    ]);
    expect(messages[1]?.ts).toBeDefined();
  });

  it("a settled run with nothing committed keeps rendering — no blank gap", () => {
    const run = liveRun([
      ...streamedText("You are on Jobs."),
      streamEvent({ type: "execution-end", stopReason: "end" }),
    ]);
    const messages = toChatMessages([user], { runs: [run] });

    expect(messages[1]).toMatchObject({
      key: "exec-1#1",
      status: "committed",
      text: "You are on Jobs.",
    });
    expect(messages[1]?.run?.end?.outcome).toBe("succeeded");
  });

  it("an earlier execution's committed messages are never suppressed", () => {
    const messages = toChatMessages([tickEntry("exec-0", 1, [text("earlier answer")]), user], {
      runs: [liveRun(streamedText("…"))],
    });

    expect(messages.map((m) => m.text)).toEqual(["earlier answer", "go to jobs", "…"]);
  });

  it("a boundary for the live execution settles the hand-off by itself", () => {
    const run = liveRun([
      streamEvent({ type: "execution-start" }),
      streamEvent({
        type: "execution-end",
        stopReason: "error",
        error: { message: "API key not valid", name: "ProviderRejected" },
      }),
    ]);
    const messages = toChatMessages(
      [
        user,
        boundary("exec-1", "failed", {
          kind: "failed",
          error: { _tag: "ProviderRejected", message: "API key not valid" },
        }),
      ],
      { runs: [run] },
    );

    expect(messages.map((m) => [m.key, m.run?.end?.outcome])).toEqual([
      [idOf(user), undefined],
      ["exec-1#0", "failed"],
    ]);
  });

  it("a run that failed before its first tick shows its end before the boundary lands", () => {
    const run = liveRun([
      streamEvent({
        type: "execution-end",
        stopReason: "error",
        error: { message: "deadline exceeded", name: "ProviderTimeout" },
      }),
    ]);
    const messages = toChatMessages([user], { runs: [run] });

    expect(messages[1]).toMatchObject({ key: "exec-1#0", parts: [] });
    expect(messages[1]?.run?.end?.cause?.message).toBe("deadline exceeded");
  });

  it("a host dispatch with no tool_use block is on the run's calls, not its parts", () => {
    const run = liveRun([
      ...streamedText("working"),
      streamEvent({ type: "tool-dispatch-start", callId: "c2", name: "audit", via: "dispatch" }),
    ]);
    const [, message] = toChatMessages([user], { runs: [run] });

    expect(calls(message)).toEqual([]);
    expect(message?.run?.toolCalls.map((call) => call.callId)).toEqual(["c2"]);
  });

  it("segments take a classifier, so a third kind is reachable from history", () => {
    const [message] = toChatMessages([
      entry({ role: "assistant", content: [text("one"), reasoning("two")] }),
    ]);
    const grouped = segments(message!, (part) =>
      part.type === "reasoning" ? "scratchpad" : "response",
    );

    expect(grouped.map((segment) => segment.kind)).toEqual(["response", "scratchpad"]);
  });
});

describe("asks and browser calls decorate their tool-call parts", () => {
  const entries = [tickEntry("e1", 1, [toolUse("c1", "delete_file", { path: "/tmp/x" })])];

  it("a tool-confirmation ask becomes the part's approval and marks it awaiting", async () => {
    const ask = confirmationAsk("c1", "Delete /tmp/x?");
    const part = calls(toChatMessages(entries, { asks: [ask] })[0])[0];

    expect(part?.state).toBe("awaiting-approval");
    expect(part?.approval).toMatchObject({
      message: "Delete /tmp/x?",
      arguments: { path: "/tmp/x" },
    });
    await part?.approval?.approve({ always: true });
    expect(ask.accept).toHaveBeenCalledWith({ always: true, approved: true });
    await part?.approval?.deny("no");
    expect(ask.decline).toHaveBeenCalledWith("no");
  });

  it("an ask for another call leaves the part alone", () => {
    const part = calls(toChatMessages(entries, { asks: [confirmationAsk("c9")] })[0])[0];
    expect(part?.approval).toBeUndefined();
    expect(part?.state).toBe("pending");
  });

  it("an unanswered browser call gives the part `respond`", async () => {
    const respond = vi.fn(async () => {});
    const call = {
      toolCallId: "c1",
      name: "delete_file",
      sessionId: "session-1",
      input: {},
      target: undefined,
      correlationId: "corr-1",
      receivedAt: 0,
      respond,
    } satisfies ClientToolCallHandle;
    const part = calls(toChatMessages(entries, { unansweredCalls: [call] })[0])[0];

    await part?.respond?.("ok");
    expect(respond).toHaveBeenCalledWith("ok");
  });
});

describe("what a message carries", () => {
  it("the committed entries a message folds are carried on it", () => {
    const ask = entry({
      role: "user",
      content: [text("schedule?")],
      metadata: { executionId: "e1" },
    });
    const first = tickEntry("e1", 1, [toolUse("c1", "resource_read")]);
    const tool = result("c1", "resource_read", [text("x")]);
    const last = tickEntry("e1", 2, [text("Nothing today.")]);
    const messages = toChatMessages([ask, first, tool, last]);

    expect(messages[0]?.entries).toEqual([ask]);
    expect(messages[1]?.entries).toEqual([first, last]);
  });

  it("every message knows which execution produced it, whatever its role", () => {
    const messages = toChatMessages([
      entry({ role: "user", content: [text("go")], metadata: { executionId: "e1" } }),
      tickEntry("e1", 1, [toolUse("c1", "search")]),
      result("c1", "search", [text("found")]),
      tickEntry("e1", 2, [text("here it is")]),
      entry({
        role: "event",
        content: [{ type: "system_event", event: "compaction", source: "timeline" }],
        metadata: { executionId: "e1" },
      }),
      boundary("e1", "failed"),
    ]);

    expect(messages.map((m) => m.executionId)).toEqual(["e1", "e1", "e1"]);
  });

  it("an entry with no execution id yields a message with none", () => {
    const [message] = toChatMessages([entry({ role: "assistant", content: [text("hi")] })]);
    expect(message?.executionId).toBeUndefined();
  });

  it("text joins the text parts and ignores every other kind", () => {
    const [message] = toChatMessages([
      entry({ role: "assistant", content: [text("one"), reasoning("no"), text("two")] }),
    ]);
    expect(message?.text).toBe("onetwo");
  });
});
