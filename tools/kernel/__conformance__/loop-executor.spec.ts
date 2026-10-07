import { describe, expect, it } from "vitest";
import { call, finish, say } from "../model/scripted.ts";
import { echoTool, messagesOf, setup } from "./fixtures.ts";

describe("loop executor — happy path", () => {
  it("runs one tick, returns a succeeded terminal", async () => {
    const { session } = await setup({ turns: [[say("hi"), finish()]] });
    const result = await (await session.send({ messages: "hello" })).result;
    expect(result.status).toBe("completed");
    expect(result.ticks).toBe(1);
    expect(result.stopReason).toBe("end");
  });

  it("writes the assistant entry once per tick", async () => {
    const { session, stores } = await setup({ turns: [[say("do"), say("ne"), finish()]] });
    await (
      await session.send({ messages: "hello" })
    ).result;
    const messages = messagesOf(await stores.timeline.read("s1"));
    const assistant = messages.filter((m) => m.role === "assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0]?.content).toEqual([{ type: "text", text: "done" }]);
  });
});

describe("loop executor — tool-call round-trip", () => {
  it("dispatches each tool call and accumulates results", async () => {
    const { session, stores } = await setup({
      turns: [
        [...call("tc-1", "calculator", { expression: "1 + 1" }), finish("tool_use")],
        [say("= 2"), finish()],
      ],
      tools: [echoTool("calculator", async () => "2")],
    });
    const result = await (await session.send({ messages: "1 + 1?" })).result;
    expect(result.ticks).toBeGreaterThanOrEqual(2);
    expect(result.toolResults).toHaveLength(1);
    expect(result.toolResults[0]).toMatchObject({
      name: "calculator",
      content: [{ type: "text", text: "2" }],
    });
    expect(result.toolResults[0]?.isError).toBeUndefined();
    const toolEntries = messagesOf(await stores.timeline.read("s1")).filter(
      (m) => m.role === "tool",
    );
    expect(toolEntries).toHaveLength(1);
  });
});

describe("loop executor — max ticks", () => {
  it("terminates with stopReason max_ticks when the loop would continue past the bound", async () => {
    const { session } = await setup({
      turns: [[...call("tc-x", "calculator"), finish("tool_use")]],
      tools: [echoTool("calculator")],
      maxTicks: 2,
    });
    const result = await (await session.send({ messages: "loop" })).result;
    expect(result.status).toBe("completed");
    expect(result.ticks).toBe(2);
    expect(result.stopReason).toBe("max_ticks");
  });
});

describe("loop executor — abort", () => {
  it("abort with unknown execution id is a no-op", async () => {
    const { host } = await setup({ turns: [[finish()]] });
    await expect(host.abort("no-such")).resolves.toBeUndefined();
  });
});
