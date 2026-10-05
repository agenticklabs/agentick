import { describe, expect, it, vi } from "vitest";
import { MAX_PASSES, RenderDidNotConverge } from "../compiler/fixpoint.ts";
import { Execution } from "../loop/lifecycle.ts";
import { call, finish, say } from "../model/scripted.ts";
import { veto } from "../runtime/outcome.ts";
import { timelineKey, type TimelineEntry } from "../stores/index.ts";
import { Tool } from "../tools/tool.ts";
import { echoTool, setup } from "./fixtures.ts";

const kinds = (entries: readonly TimelineEntry[]) =>
  entries.map((e) => `${e.kind}:${e.metadata["status"] ?? ""}`);

describe("kernel — streaming persistence", () => {
  it("a partial assistant entry exists the moment the first chunk lands, with the chunks verbatim", async () => {
    const release = Promise.withResolvers<void>();
    const { session, stores } = await setup({
      turns: [[say("hel"), { hold: release.promise }, say("lo"), finish()]],
    });
    const turn = await session.send({ messages: "hi" });
    await vi.waitFor(async () =>
      expect(kinds(await stores.timeline.read("s1"))).toEqual(["user:", "assistant:streaming"]),
    );
    const partial = (await stores.timeline.read("s1"))[1];
    expect(partial?.content).toEqual([{ type: "text", text: "hel" }]);
    expect(partial?.metadata["chunks"]).toEqual([{ type: "text_delta", text: "hel" }]);
    release.resolve();
    await turn.result;
    const sealed = (await stores.timeline.read("s1"))[1];
    expect(sealed?.metadata["status"]).toBe("sealed");
    expect(sealed?.metadata["chunks"]).toEqual([say("hel"), say("lo"), finish()]);
  });
});

describe("kernel — early dispatch", () => {
  it("early dispatch starts a tool before the stream finishes", async () => {
    const release = Promise.withResolvers<void>();
    const ran = Promise.withResolvers<void>();
    const { session } = await setup({
      turns: [
        [...call("c1", "lookup"), { hold: release.promise }, finish("tool_use")],
        [say("ok"), finish()],
      ],
      tools: [echoTool("lookup", async () => (ran.resolve(), "found"))],
    });
    const turn = await session.send({ messages: "go" });
    await ran.promise;
    release.resolve();
    await expect(turn.result).resolves.toMatchObject({ stopReason: "end" });
  });

  it("results are appended only after the assistant entry seals, and in call order", async () => {
    const release = Promise.withResolvers<void>();
    const slow = Promise.withResolvers<void>();
    const { session, stores } = await setup({
      turns: [
        [
          ...call("c1", "slow"),
          ...call("c2", "fast"),
          { hold: release.promise },
          finish("tool_use"),
        ],
        [say("done"), finish()],
      ],
      tools: [
        echoTool("slow", async () => (await slow.promise, "slow")),
        echoTool("fast", async () => "fast"),
      ],
    });
    const turn = await session.send({ messages: "go" });
    await vi.waitFor(async () =>
      expect((await stores.timeline.read("s1"))[1]?.metadata["chunks"]).toHaveLength(6),
    );
    slow.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(kinds(await stores.timeline.read("s1"))).toEqual(["user:", "assistant:streaming"]);
    release.resolve();
    await turn.result;
    const entries = await stores.timeline.read("s1");
    expect(kinds(entries).slice(1, 4)).toEqual([
      "assistant:sealed",
      "tool_result:",
      "tool_result:",
    ]);
    expect(entries.slice(2, 4).map((e) => e.content[0])).toMatchObject([
      { toolUseId: "c1" },
      { toolUseId: "c2" },
    ]);
  });

  it("generation is never cut by a tool outcome: a failing tool does not stop the stream", async () => {
    const { session, stores } = await setup({
      turns: [
        [...call("c1", "breaks"), say("still talking"), finish("tool_use")],
        [say("ok"), finish()],
      ],
      tools: [
        echoTool("breaks", async () => {
          throw new Error("tool broke");
        }),
      ],
    });
    const result = await (await session.send({ messages: "go" })).result;
    const assistant = (await stores.timeline.read("s1"))[1];
    expect(assistant?.content.at(-1)).toEqual({ type: "text", text: "still talking" });
    expect(result.toolResults[0]).toMatchObject({
      isError: true,
      content: [{ text: "Error: tool broke" }],
    });
  });

  it("a mid-stream failure keeps the partial assistant entry with its tool_use blocks and the finished tool results attach to them", async () => {
    const providerDown = new Error("provider down");
    const { session, stores } = await setup({
      turns: [[...call("c1", "lookup"), say("partial"), { fail: providerDown }]],
      tools: [echoTool("lookup", async () => "found")],
    });
    const turn = await session.send({ messages: "go" });
    await expect(turn.result).rejects.toBe(providerDown);
    const entries = await stores.timeline.read("s1");
    expect(kinds(entries)).toEqual(["user:", "assistant:interrupted", "tool_result:"]);
    expect(entries[1]?.content).toEqual([
      { type: "tool_use", toolUseId: "c1", name: "lookup", input: {} },
      { type: "text", text: "partial" },
    ]);
    expect(entries[2]?.content[0]).toMatchObject({ toolUseId: "c1", content: [{ text: "found" }] });
    expect((await stores.executions.get(turn.executionId))?.status).toBe("failed");
  });
});

describe("kernel — resume", () => {
  it("an idempotent tool with an unknown result is re-run on the next drive while a non-idempotent one yields a synthetic interrupted result", async () => {
    const runs: string[] = [];
    const { session, stores, model } = await setup({
      turns: [[say("recovered"), finish()]],
      tools: [
        echoTool("weather", async () => (runs.push("weather"), "sunny"), { idempotentHint: true }),
        echoTool("send_sms", async () => (runs.push("send_sms"), "sent")),
      ],
    });
    const at = Date.now();
    await stores.timeline.put("s1", {
      id: "assistant:e1:0",
      kind: "assistant",
      content: [
        { type: "tool_use", toolUseId: "c1", name: "weather", input: {} },
        { type: "tool_use", toolUseId: "c2", name: "send_sms", input: {} },
      ],
      metadata: { status: "sealed" },
    });
    await stores.executions.put({
      id: "e1",
      sessionId: "s1",
      status: "running",
      tick: 0,
      steps: {
        "render:0": {
          status: "done",
          value: { system: "", messages: [], tools: [{ name: "weather" }, { name: "send_sms" }] },
          at,
        },
        "model:0": {
          status: "done",
          value: {
            content: [
              { type: "tool_use", toolUseId: "c1", name: "weather", input: {} },
              { type: "tool_use", toolUseId: "c2", name: "send_sms", input: {} },
            ],
            stopReason: "tool_use",
            status: "sealed",
          },
          at,
        },
        "tool:0:c1": { status: "started", at },
        "tool:0:c2": { status: "started", at },
      },
    });
    const result = await (await session.drive("e1")).result;
    expect(runs).toEqual(["weather"]);
    expect(model.requests).toHaveLength(1);
    expect(result.toolResults).toMatchObject([
      { toolUseId: "c1", content: [{ text: "sunny" }] },
      {
        toolUseId: "c2",
        isError: true,
        content: [{ text: "interrupted: send_sms may or may not have run" }],
      },
    ]);
    expect(result).toMatchObject({ ticks: 2, response: "recovered" });
  });

  it("a model step in flight when the drive died recovers its persisted chunks as an interrupted output", async () => {
    const { session, stores, model } = await setup({
      turns: [[say("next tick"), finish()]],
      tools: [echoTool("lookup", async () => "found", { readOnlyHint: true })],
    });
    const at = Date.now();
    await stores.timeline.put("s1", {
      id: "assistant:e2:0",
      kind: "assistant",
      content: [],
      metadata: { status: "streaming", chunks: [...call("c1", "lookup"), say("half")] },
    });
    await stores.executions.put({
      id: "e2",
      sessionId: "s1",
      status: "running",
      tick: 0,
      steps: {
        "render:0": {
          status: "done",
          value: { system: "", messages: [], tools: [{ name: "lookup" }] },
          at,
        },
        "model:0": { status: "started", at },
      },
    });
    const result = await (await session.drive("e2")).result;
    expect(model.requests).toHaveLength(1);
    const entries = await stores.timeline.read("s1");
    expect(kinds(entries).slice(0, 2)).toEqual(["assistant:interrupted", "tool_result:"]);
    expect(result.toolResults).toMatchObject([{ toolUseId: "c1", content: [{ text: "found" }] }]);
  });

  it("ctx.tool.step is memoized on the execution record under tool:<tick>:<callId>:<id> and callId is the provider's id", async () => {
    let charged = 0;
    const seen: string[] = [];
    const { session, stores } = await setup({
      turns: [
        [...call("call_abc", "charge"), finish("tool_use")],
        [say("ok"), finish()],
      ],
      tools: [
        echoTool("charge", async (_input, ctx) => {
          seen.push(ctx.tool.callId);
          return ctx.tool.step("payment", async () => `charge-${++charged}`);
        }),
      ],
    });
    const turn = await session.send({ messages: "pay" });
    await turn.result;
    const record = await stores.executions.get(turn.executionId);
    expect(seen).toEqual(["call_abc"]);
    expect(record?.steps["tool:0:call_abc:payment"]).toMatchObject({
      status: "done",
      value: "charge-1",
    });
  });
});

describe("kernel — render fixpoint", () => {
  it("render fixpoint re-renders when a post-collection step writes a key the render read", async () => {
    let passes = 0;
    const { session, model } = await setup({
      turns: [[say("ok"), finish()]],
      postCollection: [async () => (++passes === 1 ? [timelineKey("s1")] : [])],
    });
    await (
      await session.send({ messages: "hi" })
    ).result;
    expect(passes).toBe(2);
    expect(model.requests).toHaveLength(1);
  });

  it("a post-collection write to a key the render did not read does not re-render", async () => {
    let passes = 0;
    const { session } = await setup({
      turns: [[say("ok"), finish()]],
      postCollection: [async () => (++passes, ["session:elsewhere"])],
    });
    await (
      await session.send({ messages: "hi" })
    ).result;
    expect(passes).toBe(1);
  });

  it("render fixpoint throws after MAX_PASSES", async () => {
    let passes = 0;
    const { session, model } = await setup({
      turns: [[say("ok"), finish()]],
      postCollection: [async () => (++passes, [timelineKey("s1")])],
    });
    await expect((await session.send({ messages: "hi" })).result).rejects.toBeInstanceOf(
      RenderDidNotConverge,
    );
    expect(passes).toBe(MAX_PASSES);
    expect(model.requests).toHaveLength(0);
  });
});

describe("kernel — lifecycle and interceptors", () => {
  it("an Execution.Tick hook returning { stop: true } ends the execution after that tick", async () => {
    const { session } = await setup({
      turns: [[...call("c1", "lookup"), finish("tool_use")]],
      tools: [echoTool("lookup")],
    });
    session.hook(Execution.Tick, async () => ({ stop: true }));
    const result = await (await session.send({ messages: "go" })).result;
    expect(result).toMatchObject({ ticks: 1, stopReason: "tool_use" });
  });

  it("Execution.Start and Execution.End are hookable and see the execution id and final status", async () => {
    const { host, session } = await setup({ turns: [[say("ok"), finish()]] });
    const seen: string[] = [];
    host.hook(
      Execution.Start,
      async (input, _ctx, next) => (seen.push(`start ${input.executionId}`), next(input)),
    );
    session.hook(
      Execution.End,
      async (input, _ctx, next) => (seen.push(`end ${input.status}`), next(input)),
    );
    const turn = await session.send({ messages: "hi" });
    await turn.result;
    expect(seen).toEqual([`start ${turn.executionId}`, "end completed"]);
  });

  it("app interceptors run outside session interceptors on Tool.Dispatch", async () => {
    const { host, session } = await setup({
      turns: [[...call("c1", "lookup"), finish("tool_use")], [finish()]],
      tools: [echoTool("lookup")],
    });
    const order: string[] = [];
    session.use(Tool.Dispatch, async (input, _ctx, next) => (order.push("session"), next(input)));
    host.use(Tool.Dispatch, async (input, _ctx, next) => (order.push("app"), next(input)));
    await (
      await session.send({ messages: "go" })
    ).result;
    expect(order).toEqual(["app", "session"]);
  });

  it("a guard veto on Tool.Dispatch reaches the model as an error result and the handler does not run", async () => {
    let ran = false;
    const { host, session, stores } = await setup({
      turns: [
        [...call("c1", "send_sms"), finish("tool_use")],
        [say("understood"), finish()],
      ],
      tools: [echoTool("send_sms", async () => ((ran = true), "sent"))],
    });
    host.guard(Tool.Dispatch, () => veto("a non-owner turn may speak, not act"));
    const result = await (await session.send({ messages: "go" })).result;
    expect(ran).toBe(false);
    expect(result.toolResults[0]).toMatchObject({
      isError: true,
      content: [{ text: "Vetoed: a non-owner turn may speak, not act" }],
    });
    expect(result.response).toBe("understood");
    expect((await stores.timeline.read("s1")).filter((e) => e.kind === "tool_result")).toHaveLength(
      1,
    );
  });

  it("aborting a running execution aborts the model stream and ends the record interrupted", async () => {
    const { host, session, stores, model } = await setup({
      turns: [[say("thinking"), { hold: new Promise(() => {}) }]],
    });
    const turn = await session.send({ messages: "go" });
    await vi.waitFor(() => expect(model.signals).toHaveLength(1));
    await host.abort(turn.executionId);
    await expect(turn.result).rejects.toBeDefined();
    expect(model.signals[0]?.aborted).toBe(true);
    expect((await stores.executions.get(turn.executionId))?.status).toBe("interrupted");
    expect((await stores.timeline.read("s1"))[1]?.metadata["status"]).toBe("interrupted");
  });

  it("ending the session aborts its running drive, waits for it, and Execution.End still runs with status interrupted", async () => {
    const { session, stores, model } = await setup({
      turns: [[say("thinking"), { hold: new Promise(() => {}) }]],
    });
    const ended: string[] = [];
    session.hook(
      Execution.End,
      async (input, _ctx, next) => (ended.push(input.status), next(input)),
    );
    const turn = await session.send({ messages: "go" });
    const failure = turn.result.catch((error: unknown) => error);
    await vi.waitFor(() => expect(model.signals).toHaveLength(1));
    await session.end();
    expect(model.signals[0]?.aborted).toBe(true);
    expect((await stores.executions.get(turn.executionId))?.status).toBe("interrupted");
    expect(ended).toEqual(["interrupted"]);
    expect(await failure).toMatchObject({
      name: "OwnerClosed",
      message: "owner closed: session:s1",
    });
  });
});
