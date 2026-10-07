import type { AdapterDelta } from "@agentick/spec";
import { describe, expect, it, vi } from "vitest";
import { Loop } from "../loop/lifecycle.ts";
import { call, finish, say } from "../model/scripted.ts";
import { type ContentBlock, SessionClosedError } from "@agentick/spec";
import { entryId, messageEntry } from "../stores/index.ts";
import { echoTool, messagesOf, setup } from "./fixtures.ts";

/** An independent fold of raw chunks: consecutive text deltas join; a completed tool call is a block. */
function referenceFold(chunks: readonly AdapterDelta[]): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const chunk of chunks) {
    const last = blocks.at(-1);
    if (chunk.type === "content-delta") {
      if (last?.type === "text")
        blocks[blocks.length - 1] = { type: "text", text: last.text + chunk.delta };
      else blocks.push({ type: "text", text: chunk.delta });
    }
    if (chunk.type === "tool-call") {
      blocks.push({
        type: "tool_use",
        toolUseId: chunk.callId,
        name: chunk.name,
        input: { ...chunk.input },
      });
    }
  }
  return blocks;
}

describe("carried — loop (kernel-inventory §2)", () => {
  it("provisionalContinue = toolCalls > 0, independent of the provider's stopReason (the Gemini fix)", async () => {
    const { session, model } = await setup({
      turns: [
        [...call("c1", "lookup"), finish("end")],
        [say("done"), finish("tool_use")],
      ],
      tools: [echoTool("lookup")],
    });
    const result = await (await session.send({ messages: "go" })).result;
    expect(model.requests).toHaveLength(2);
    expect(result).toMatchObject({ ticks: 2, stopReason: "tool_use", response: "done" });
  });

  it("abort() on an unknown execution id changes nothing: no record, no drive, the next send runs", async () => {
    const { host, session, stores } = await setup({ turns: [[say("ok"), finish()]] });
    await host.abort("exec:unknown");
    expect(await stores.executions.get("exec:unknown")).toBeUndefined();
    expect(session.drives.size).toBe(0);
    await expect((await session.send({ messages: "hi" })).result).resolves.toMatchObject({
      status: "completed",
    });
  });
});

describe("carried — session (kernel-inventory §3)", () => {
  it("timeline writes: the input entry carries its executionId stamp", async () => {
    const { session, stores } = await setup({ turns: [[say("ok"), finish()]] });
    const turn = await session.send({ messages: "hi" });
    await turn.result;
    const [user] = messagesOf(await stores.timeline.read("s1"));
    expect(user).toMatchObject({ role: "user", metadata: { executionId: turn.executionId } });
  });

  it("timeline writes: an assistant entry only when the output is non-empty", async () => {
    const { session, stores } = await setup({ turns: [[finish()]] });
    await (
      await session.send({ messages: "hi" })
    ).result;
    expect(messagesOf(await stores.timeline.read("s1")).map((m) => m.role)).toEqual(["user"]);
  });

  it("canceled with a partial result: the drive ends interrupted and its partial work is on the timeline", async () => {
    const { host, session, stores } = await setup({
      turns: [[...call("c1", "lookup"), say("half"), { hold: new Promise(() => {}) }]],
      tools: [echoTool("lookup", async () => "found")],
    });
    const ended: string[] = [];
    session.hook(Loop.Drive, async (input, _ctx, next) => {
      try {
        return await next(input);
      } finally {
        ended.push((await stores.executions.get(input.executionId))!.status);
      }
    });
    const turn = await session.send({ messages: "go" });
    await vi.waitFor(async () =>
      expect((await stores.executions.get(turn.executionId))?.steps["tool:0:c1"]).toMatchObject({
        status: "done",
      }),
    );
    await host.abort(turn.executionId);
    await expect(turn.result).rejects.toMatchObject({ _tag: "OwnerClosed" });
    expect((await stores.executions.get(turn.executionId))?.status).toBe("interrupted");
    expect(ended).toEqual(["interrupted"]);
    const [, assistant, result] = messagesOf(await stores.timeline.read("s1"));
    expect(assistant).toMatchObject({ metadata: { status: "interrupted" } });
    expect(assistant?.content).toEqual([
      { type: "tool_use", toolUseId: "c1", name: "lookup", input: {} },
      { type: "text", text: "half" },
    ]);
    expect(result?.content[0]).toMatchObject({ toolUseId: "c1", content: [{ text: "found" }] });
  });

  it("a closed harness refuses every operation, not only send", async () => {
    const { session, stores } = await setup({ turns: [[say("ok"), finish()]] });
    await stores.executions.put({
      id: "e1",
      sessionId: "s1",
      status: "running",
      tick: 0,
      steps: {},
    });
    await session.end();
    const refusals = await Promise.all([
      session.send({ messages: "x" }).catch((e: unknown) => e),
      session.drive("e1").catch((e: unknown) => e),
      session
        .answer({ executionId: "e1", askId: "ask:0:c1", action: "accept" })
        .catch((e: unknown) => e),
      session
        .appendEntry(messageEntry({ id: "u9", role: "user", content: [] }))
        .catch((e: unknown) => e),
    ]);
    expect(refusals.map((e) => e instanceof SessionClosedError)).toEqual([true, true, true, true]);
    expect((await stores.executions.get("e1"))?.lease).toBeUndefined();
    expect((await stores.timeline.read("s1")).map(entryId)).not.toContain("u9");
  });
});

describe("carried — executors (kernel-inventory §5)", () => {
  it("verbatim persistence: the assistant entry's chunks are the canonical stream as received (the round trip's start, the provider's deltas, its terminal message) and its content is their fold", async () => {
    const sealed = [
      say("a"),
      ...call("c1", "lookup", { q: 1 }),
      say("b"),
      say("c"),
      finish("tool_use"),
    ];
    const { session, stores } = await setup({
      turns: [sealed, [say("x"), { fail: new Error("provider down") }]],
      tools: [echoTool("lookup")],
    });
    await (await session.send({ messages: "go" })).result.catch(() => {});
    const assistants = messagesOf(await stores.timeline.read("s1")).filter(
      (m) => m.role === "assistant",
    );
    expect(assistants.map((m) => m.metadata?.["status"])).toEqual(["sealed", "interrupted"]);
    const chunks = assistants[0]?.metadata?.["chunks"] as AdapterDelta[];
    expect(chunks[0]).toEqual({ type: "message-start", role: "assistant" });
    expect(chunks.slice(1, 1 + sealed.length)).toEqual(sealed);
    expect(chunks.slice(1 + sealed.length).map((c) => c.type)).toEqual(["message"]);
    for (const message of assistants) {
      expect(message.content).toEqual(
        referenceFold(message.metadata?.["chunks"] as AdapterDelta[]),
      );
    }
  });

  it("a tool the model was shown always dispatches: the request's tools and the dispatch map come from one render", async () => {
    const ran: string[] = [];
    const { session, model } = await setup({
      turns: [
        [...call("c1", "alpha"), ...call("c2", "beta"), finish("tool_use")],
        [say("ok"), finish()],
      ],
      tools: [
        echoTool("alpha", async () => (ran.push("alpha"), "a")),
        echoTool("beta", async () => (ran.push("beta"), "b")),
      ],
    });
    const result = await (await session.send({ messages: "go" })).result;
    expect(model.requests[0]?.tools?.map((t) => t.name)).toEqual(["alpha", "beta"]);
    expect(model.requests[0]?.tools?.[0]?.inputSchema).toEqual({});
    expect(ran.toSorted()).toEqual(["alpha", "beta"]);
    expect(result.toolResults.every((r) => !r.isError)).toBe(true);
  });

  it("on a re-drive the memoized request's tools rebind by rendering again: a shown tool still dispatches", async () => {
    const ran: string[] = [];
    const { session, stores } = await setup({
      turns: [[say("ok"), finish()]],
      tools: [echoTool("lookup", async () => (ran.push("lookup"), "found"))],
    });
    const at = Date.now();
    await stores.executions.put({
      id: "e1",
      sessionId: "s1",
      status: "running",
      tick: 0,
      steps: {
        "render:0": {
          status: "done",
          value: { system: "", messages: [], tools: [{ name: "lookup" }] },
          at,
        },
        "model:0": {
          status: "done",
          value: {
            content: [{ type: "tool_use", toolUseId: "c1", name: "lookup", input: {} }],
            stopReason: "tool_use",
            status: "sealed",
          },
          at,
        },
      },
    });
    const result = await (await session.drive("e1")).result;
    expect(ran).toEqual(["lookup"]);
    expect(result.toolResults[0]).toMatchObject({ toolUseId: "c1", content: [{ text: "found" }] });
  });

  it("limit, pinned: a tool the memoized request showed but the current render no longer declares is ToolNotFoundError (code is not data)", async () => {
    const tools = [echoTool("lookup")];
    const { session, stores } = await setup({ turns: [[say("ok"), finish()]], tools });
    tools.length = 0;
    const at = Date.now();
    await stores.executions.put({
      id: "e1",
      sessionId: "s1",
      status: "running",
      tick: 0,
      steps: {
        "render:0": {
          status: "done",
          value: { system: "", messages: [], tools: [{ name: "lookup" }] },
          at,
        },
        "model:0": {
          status: "done",
          value: {
            content: [{ type: "tool_use", toolUseId: "c1", name: "lookup", input: {} }],
            stopReason: "tool_use",
            status: "sealed",
          },
          at,
        },
      },
    });
    const result = await (await session.drive("e1")).result;
    expect(result.toolResults[0]).toMatchObject({
      isError: true,
      content: [{ text: "ToolNotFoundError: tool lookup not found" }],
    });
  });
});
