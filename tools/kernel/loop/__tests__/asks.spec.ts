import { describe, expect, it, vi } from "vitest";
import type { SessionMessage } from "@agentick/spec";
import { collectStream, echoTool, messagesOf, setup } from "../../__conformance__/fixtures.ts";
import { call, finish, say } from "../../model/scripted.ts";
import { tick } from "../../runtime/__tests__/fixtures.ts";
import { Vetoed } from "../../runtime/outcome.ts";
import { MemorySchedulerStore, type ScheduledEntry } from "../../scheduler/scheduler.ts";
import type { ToolContext } from "../../tools/tool.ts";
import type { AskRequest } from "../asks.ts";
import { AskClosed } from "../asks.ts";

const asking = (name: string, request: Partial<AskRequest> = {}) =>
  echoTool(name, async (_input, ctx: ToolContext) => {
    const answer = await ctx.elicit.form({ title: `${name}?`, lingerMs: 0, ...request });
    return `${name}:${answer.action}`;
  });

const twoTicks = (...calls: [string, string][]) => [
  [...calls.flatMap(([id, name]) => call(id, name)), finish("tool_use")],
  [say("done"), finish()],
];

const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: { cause?: unknown }) => error.cause,
  );

/** Tool-use ids with no tool_result in the run of tool messages right after their assistant message. */
function unanswered(messages: readonly SessionMessage[]): string[] {
  return messages.flatMap((message, i) => {
    if (message.role !== "assistant") return [];
    const following = messages.slice(i + 1);
    const end = following.findIndex((m) => m.role !== "tool");
    const results = new Set(
      following.slice(0, end === -1 ? undefined : end).flatMap((m) => m.toolCallId ?? []),
    );
    return message.content.flatMap((b) =>
      b.type === "tool_use" && !results.has(b.toolUseId) ? [b.toolUseId] : [],
    );
  });
}

describe("asks — raising", () => {
  it("ctx.elicit.form writes a pending ask on the execution record, raises it as a bus event and ends the drive input_required", async () => {
    const { session, stores } = await setup({
      principal: "owner",
      turns: twoTicks(["c1", "approve"]),
      tools: [asking("approve")],
    });
    const turn = await session.send({ messages: "approve it" });
    const [events, result] = await Promise.all([collectStream(turn.events), turn.result]);
    expect(result).toMatchObject({ status: "input_required", stopReason: "input_required" });
    const record = await stores.executions.get(turn.executionId);
    expect(record).toMatchObject({
      status: "input_required",
      steps: { "tool:0:c1": { status: "parked" } },
    });
    expect(record?.lease).toBeUndefined();
    expect(record?.asks?.["ask:0:c1"]).toMatchObject({
      id: "ask:0:c1",
      kind: "elicit",
      status: "pending",
      address: { principal: "owner" },
      request: { title: "approve?" },
    });
    expect(events.filter((e) => e.type === "ask")).toMatchObject([{ ask: { id: "ask:0:c1" } }]);
    const results = messagesOf(await stores.timeline.read("s1")).filter((m) => m.role === "tool");
    expect(results).toEqual([]);
  });
});

describe("asks — linger", () => {
  it("an answer within the linger continues the same drive: one drive in the journal", async () => {
    const { host, session, stores } = await setup({
      turns: twoTicks(["c1", "approve"]),
      tools: [asking("approve", { lingerMs: 5_000 })],
    });
    const turn = await session.send({ messages: "approve it" });
    await vi.waitFor(async () =>
      expect((await stores.executions.get(turn.executionId))?.asks?.["ask:0:c1"]).toBeDefined(),
    );
    const answered = await session.answer({
      executionId: turn.executionId,
      askId: "ask:0:c1",
      action: "accept",
    });
    expect(answered.turn).toBeUndefined();
    const result = await turn.result;
    expect(result).toMatchObject({ status: "completed", response: "done" });
    expect(result.toolResults).toMatchObject([{ content: [{ text: "approve:accept" }] }]);
    const starts = host.substrate.journal.read({
      prefix: "loop:drive",
      executionId: turn.executionId,
    });
    expect(starts).toHaveLength(1);
  });

  it("a linger that expires ends the drive input_required, the timeout is a scheduler entry, and the answer starts one new drive at the same tick", async () => {
    const scheduled: ScheduledEntry[] = [];
    const scheduler = new MemorySchedulerStore();
    const spied = {
      schedule: (entry: ScheduledEntry) => (scheduled.push(entry), scheduler.schedule(entry)),
      due: (now: number) => scheduler.due(now),
      cancel: (id: string) => scheduler.cancel(id),
    };
    const { host, session, model } = await setup({
      turns: twoTicks(["c1", "approve"]),
      tools: [asking("approve", { lingerMs: 20 })],
      host: { scheduler: spied },
    });
    const turn = await session.send({ messages: "approve it" });
    expect(await turn.result).toMatchObject({ status: "input_required" });
    expect(scheduled).toContainEqual(
      expect.objectContaining({
        id: `${turn.executionId}:linger:ask:0:c1`,
        op: "session:wake",
        input: { executionId: turn.executionId, askId: "ask:0:c1" },
      }),
    );
    const answered = await session.answer({
      executionId: turn.executionId,
      askId: "ask:0:c1",
      action: "accept",
    });
    const result = await answered.turn!.result;
    expect(result).toMatchObject({ status: "completed", response: "done" });
    expect(model.requests).toHaveLength(2);
    const starts = host.substrate.journal.read({
      prefix: "loop:drive",
      executionId: turn.executionId,
    });
    expect(starts).toHaveLength(2);
  });
});

describe("asks — answering", () => {
  it("the second answer to an ask is rejected: the first answer wins", async () => {
    const { session } = await setup({
      turns: twoTicks(["c1", "approve"]),
      tools: [asking("approve")],
    });
    const turn = await session.send({ messages: "approve it" });
    await turn.result;
    const answer = { executionId: turn.executionId, askId: "ask:0:c1" } as const;
    const first = await session.answer({ ...answer, action: "accept" });
    const second = rejection(session.answer({ ...answer, action: "decline" }));
    expect(await second).toBeInstanceOf(AskClosed);
    expect((await first.turn!.result).toolResults).toMatchObject([
      { content: [{ text: "approve:accept" }] },
    ]);
  });

  it("Session.Answer is admitted for the ask's addressee or the session owner and vetoed for anyone else", async () => {
    const { session } = await setup({
      principal: "owner",
      turns: twoTicks(["c1", "first"], ["c2", "second"]),
      tools: [asking("first", { address: { principal: "alice" } }), asking("second")],
    });
    const turn = await session.send({ messages: "ask both" });
    await turn.result;
    const answer = (askId: string) =>
      ({ executionId: turn.executionId, askId, action: "accept" }) as const;
    expect(await rejection(session.answer(answer("ask:0:c1"), "mallory"))).toBeInstanceOf(Vetoed);
    expect(await rejection(session.answer(answer("ask:0:c2"), "alice"))).toBeInstanceOf(Vetoed);
    await session.answer(answer("ask:0:c1"), "alice");
    const last = await session.answer(answer("ask:0:c2"));
    expect((await last.turn!.result).status).toBe("completed");
  });

  it("a new drive starts only when no pending asks remain", async () => {
    const { host, session, stores } = await setup({
      turns: twoTicks(["c1", "first"], ["c2", "second"]),
      tools: [asking("first"), asking("second")],
    });
    const turn = await session.send({ messages: "ask both" });
    await turn.result;
    const answer = (askId: string) =>
      ({ executionId: turn.executionId, askId, action: "accept" }) as const;
    const one = await session.answer(answer("ask:0:c1"));
    expect(one.turn).toBeUndefined();
    expect((await stores.executions.get(turn.executionId))?.status).toBe("input_required");
    const two = await session.answer(answer("ask:0:c2"));
    const result = await two.turn!.result;
    expect(result.toolResults).toMatchObject([
      { content: [{ text: "first:accept" }] },
      { content: [{ text: "second:accept" }] },
    ]);
    const starts = host.substrate.journal.read({
      prefix: "loop:drive",
      executionId: turn.executionId,
    });
    expect(starts).toHaveLength(2);
  });

  it("an ask is not a failure: a sibling tool finishes and commits before the drive ends", async () => {
    const { session, stores } = await setup({
      turns: twoTicks(["c1", "approve"], ["c2", "slow"]),
      tools: [asking("approve"), echoTool("slow", async () => (await tick(20), "slow done"))],
    });
    const turn = await session.send({ messages: "go" });
    const result = await turn.result;
    expect(result).toMatchObject({ status: "input_required" });
    expect(result.toolResults).toMatchObject([
      { toolUseId: "c2", content: [{ text: "slow done" }] },
    ]);
    const record = await stores.executions.get(turn.executionId);
    expect(record?.steps["tool:0:c2"]).toMatchObject({ status: "done" });
    const results = messagesOf(await stores.timeline.read("s1")).filter((m) => m.role === "tool");
    expect(results.map((e) => e.content[0])).toMatchObject([{ toolUseId: "c2" }]);
  });

  it("required: false with a deadline auto-declines through the scheduler and the decline is an answer that re-drives", async () => {
    const { session, stores } = await setup({
      turns: twoTicks(["c1", "optional"]),
      tools: [asking("optional", { required: false, deadline: Date.now() + 20 })],
    });
    const turn = await session.send({ messages: "maybe" });
    expect(await turn.result).toMatchObject({ status: "input_required" });
    await vi.waitFor(async () =>
      expect((await stores.executions.get(turn.executionId))?.status).toBe("completed"),
    );
    const record = await stores.executions.get(turn.executionId);
    expect(record?.asks?.["ask:0:c1"]?.status).toBe("declined");
    const results = messagesOf(await stores.timeline.read("s1")).filter((m) => m.role === "tool");
    expect(results[0]?.content[0]).toMatchObject({ content: [{ text: "optional:decline" }] });
  });
});

describe("asks — re-drive", () => {
  it("re-drive re-runs the asking handler from the top: an unstepped counter before the ask increments twice, a stepped one once", async () => {
    let unstepped = 0;
    let stepped = 0;
    const { session } = await setup({
      turns: twoTicks(["c1", "charge"]),
      tools: [
        echoTool("charge", async (_input, ctx) => {
          unstepped++;
          await ctx.tool.step("count", async () => ++stepped);
          const answer = await ctx.elicit.form({ title: "charge?", lingerMs: 0 });
          return answer.action;
        }),
      ],
    });
    const turn = await session.send({ messages: "charge" });
    await turn.result;
    const answered = await session.answer({
      executionId: turn.executionId,
      askId: "ask:0:c1",
      action: "accept",
    });
    await answered.turn!.result;
    expect({ unstepped, stepped }).toEqual({ unstepped: 2, stepped: 1 });
  });
});

describe("asks — supersede", () => {
  it("a new message over an input_required execution abandons it and its asks, and the provider-shaped history has a result for every tool_use", async () => {
    const { session, stores, model } = await setup({
      turns: [
        [...call("c1", "approve"), ...call("c2", "lookup"), finish("tool_use")],
        [say("moving on"), finish()],
      ],
      tools: [asking("approve"), echoTool("lookup")],
    });
    const first = await session.send({ messages: "approve it" });
    await first.result;
    expect(unanswered(messagesOf(await stores.timeline.read("s1")))).toEqual(["c1"]);
    const second = await session.send({ messages: "never mind" });
    await second.result;
    const old = await stores.executions.get(first.executionId);
    expect(old).toMatchObject({ status: "abandoned", stopReason: "superseded" });
    expect(old?.asks?.["ask:0:c1"]?.status).toBe("abandoned");
    const messages = messagesOf(await stores.timeline.read("s1"));
    expect(unanswered(messages)).toEqual([]);
    const synthetic = messages.find((m) => m.metadata?.["synthetic"]);
    expect(synthetic?.content[0]).toMatchObject({
      toolUseId: "c1",
      isError: true,
      content: [{ text: "cancelled: the conversation moved on" }],
    });
    const request = model.requests.at(-1)!;
    expect(request.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "tool",
      "user",
    ]);
    const answer = { executionId: first.executionId, askId: "ask:0:c1", action: "accept" } as const;
    expect(await rejection(session.answer(answer))).toBeInstanceOf(AskClosed);
  });
});
