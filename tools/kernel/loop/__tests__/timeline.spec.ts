import type { SessionMessage, TimelineEntry, TurnBoundaryEntry } from "@agentick/spec";
import { text } from "@agentick/spec/blocks";
import { describe, expect, it, vi } from "vitest";
import { echoTool, messagesOf, setup } from "../../__conformance__/fixtures.ts";
import { call, finish, say } from "../../model/scripted.ts";
import { veto } from "../../runtime/outcome.ts";
import { MemoryTimelineStore, type StoredEntry } from "../../stores/index.ts";
import { Model } from "../lifecycle.ts";

const boundaries = (entries: readonly StoredEntry[]) =>
  entries.filter((e): e is StoredEntry & TurnBoundaryEntry => e.kind === "boundary");

const appended = (
  id: string,
  role: SessionMessage["role"],
  words: string,
  visibility?: "model" | "observer" | "log" | "internal",
): TimelineEntry => ({
  kind: "message",
  message: { id, role, content: [text(words)], ts: 0 },
  ...(visibility ? { visibility } : {}),
});

describe("timeline — entries are spec's TimelineEntry", () => {
  it("the drive writes user, assistant and tool messages; a tool message carries toolCallId and name", async () => {
    const { session, stores } = await setup({
      turns: [
        [...call("c1", "lookup"), finish("tool_use")],
        [say("done"), finish()],
      ],
      tools: [echoTool("lookup")],
    });
    const turn = await session.send({ messages: "go" });
    await turn.result;
    const messages = messagesOf(await stores.timeline.read("s1"));
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(messages[2]).toMatchObject({
      id: `tool_result:${turn.executionId}:0:c1`,
      toolCallId: "c1",
      name: "lookup",
      metadata: { executionId: turn.executionId, tick: 0 },
    });
    expect(messages.every((m) => typeof m.ts === "number")).toBe(true);
  });

  it("system-role entries fold into the one leading system message; other roles keep timeline order", async () => {
    const { session, model } = await setup({ turns: [[say("ok"), finish()]] });
    await session.appendEntry(
      appended("sys1", "system", "be brief"),
      appended("ev1", "event", "job-113 activated"),
    );
    await (
      await session.send({ messages: "hi" })
    ).result;
    expect(model.requests[0]?.messages).toEqual([
      { role: "system", content: [text("You are a test."), text("be brief")] },
      { role: "event", content: [text("job-113 activated")] },
      { role: "user", content: [text("hi")] },
    ]);
  });

  it("log and observer entries never reach the model request; internal and model entries do", async () => {
    const { session, model } = await setup({ turns: [[say("ok"), finish()]] });
    await session.appendEntry(
      appended("a", "user", "for the log", "log"),
      appended("b", "user", "for observers", "observer"),
      appended("c", "user", "internal", "internal"),
      appended("d", "user", "model", "model"),
    );
    await (
      await session.send({ messages: "hi" })
    ).result;
    expect(model.requests[0]?.messages.map((m) => m.content)).toEqual([
      [text("You are a test.")],
      [text("internal")],
      [text("model")],
      [text("hi")],
    ]);
  });

  it("a boundary never reaches the model request", async () => {
    const { session, model } = await setup({
      turns: [
        [say("one"), finish()],
        [say("two"), finish()],
      ],
    });
    await (
      await session.send({ messages: "first" })
    ).result;
    await (
      await session.send({ messages: "second" })
    ).result;
    expect(model.requests[1]?.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
  });
});

describe("timeline — the turn boundary", () => {
  it("a completed execution appends one succeeded boundary with the turn's usage and stopReason", async () => {
    const { session, stores } = await setup({
      turns: [
        [...call("c1", "lookup"), finish("tool_use")],
        [say("done"), finish()],
      ],
      tools: [echoTool("lookup")],
    });
    const turn = await session.send({ messages: "go" });
    await turn.result;
    const entries = await stores.timeline.read("s1");
    expect(entries.at(-1)?.kind).toBe("boundary");
    expect(boundaries(entries)).toMatchObject([
      {
        boundary: {
          executionId: turn.executionId,
          outcome: "succeeded",
          stopReason: "end",
          usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
        },
      },
    ]);
  });

  it("a provider failure appends a failed boundary carrying the error as its stopCause", async () => {
    const { session, stores } = await setup({
      turns: [[say("half"), { fail: new Error("down") }]],
    });
    const turn = await session.send({ messages: "go" });
    await turn.result.catch(() => {});
    expect(boundaries(await stores.timeline.read("s1"))).toMatchObject([
      {
        boundary: {
          executionId: turn.executionId,
          outcome: "failed",
          stopReason: "executor_failed",
          stopCause: { kind: "failed", error: { _tag: "StreamFailed" } },
        },
      },
    ]);
  });

  it("a vetoed model call appends a vetoed boundary carrying the guard's reason", async () => {
    const { session, stores } = await setup({ turns: [[say("never"), finish()]] });
    session.guard(Model.Generate, () => veto("over budget"));
    const turn = await session.send({ messages: "go" });
    await turn.result.catch(() => {});
    expect(boundaries(await stores.timeline.read("s1"))).toMatchObject([
      {
        boundary: {
          outcome: "vetoed",
          stopReason: "vetoed",
          stopCause: { kind: "vetoed", reason: "over budget" },
        },
      },
    ]);
  });

  it("an aborted execution appends an aborted boundary", async () => {
    const release = Promise.withResolvers<void>();
    const { host, session, stores } = await setup({
      turns: [[say("half"), { hold: release.promise }, finish()]],
    });
    const turn = await session.send({ messages: "go" });
    await vi.waitFor(async () =>
      expect(messagesOf(await stores.timeline.read("s1"))).toHaveLength(2),
    );
    await host.abort(turn.executionId);
    await turn.result.catch(() => {});
    expect(boundaries(await stores.timeline.read("s1"))).toMatchObject([
      { boundary: { executionId: turn.executionId, outcome: "aborted", stopReason: "aborted" } },
    ]);
  });

  it("a parked drive appends no boundary; superseding the execution appends an aborted one after its synthetic results", async () => {
    const { session, stores } = await setup({
      turns: [
        [...call("c1", "approve"), finish("tool_use")],
        [say("moving on"), finish()],
      ],
      tools: [
        echoTool("approve", async (_input, ctx) => {
          await ctx.elicit.form({ title: "approve?", lingerMs: 0 });
          return "approved";
        }),
      ],
    });
    const first = await session.send({ messages: "approve it" });
    await first.result;
    expect(boundaries(await stores.timeline.read("s1"))).toEqual([]);
    await (
      await session.send({ messages: "never mind" })
    ).result;
    const entries = await stores.timeline.read("s1");
    expect(
      entries.map((e) => (e.kind === "boundary" ? e.boundary.outcome : e.message.role)),
    ).toEqual(["user", "assistant", "tool", "aborted", "user", "assistant", "succeeded"]);
    expect(boundaries(entries)[0]?.boundary.executionId).toBe(first.executionId);
    expect(entries[2]).not.toHaveProperty("visibility");
  });

  it("a re-drive of an execution whose release was lost rewrites its boundary in place", async () => {
    const { session, stores, model } = await setup({ turns: [[say("ok"), finish()]] });
    const turn = await session.send({ messages: "hi" });
    await turn.result;
    const before = boundaries(await stores.timeline.read("s1"));
    const record = (await stores.executions.get(turn.executionId))!;
    await stores.executions.put({ ...record, status: "running" });
    await (
      await session.drive(turn.executionId)
    ).result;
    const after = boundaries(await stores.timeline.read("s1"));
    expect(model.requests).toHaveLength(1);
    expect(after).toHaveLength(1);
    expect(after[0]?.seq).toBe(before[0]?.seq);
  });
});

describe("timeline — the memory store", () => {
  it("upserts a message by its id and a boundary by its executionId, keeping the seq", async () => {
    const store = new MemoryTimelineStore();
    const boundary = (outcome: "succeeded" | "failed"): TimelineEntry => ({
      kind: "boundary",
      ts: 0,
      boundary: { executionId: "e1", outcome },
    });
    await store.put("s", appended("m1", "user", "a"));
    await store.put("s", boundary("failed"));
    await store.put("s", appended("m2", "user", "b"));
    await store.put("s", appended("m1", "user", "a2"));
    await store.put("s", boundary("succeeded"));
    const entries = await store.read("s");
    expect(entries.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(messagesOf(entries)[0]?.content).toEqual([text("a2")]);
    expect(boundaries(entries)[0]?.boundary.outcome).toBe("succeeded");
  });
});
