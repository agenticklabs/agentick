import { describe, expect, it } from "vitest";
import * as blocks from "@agentick/spec/blocks";

import { generate, generateStream } from "../generate.js";
import { scriptedAdapter, ScriptExhaustedError } from "../testing/index.js";

const messages = [{ role: "user" as const, content: [blocks.text("hi")] }];

describe("scriptedAdapter", () => {
  it("answers every call with a plain string", async () => {
    const model = scriptedAdapter("OK.");
    await generate({ model, messages });
    const result = await generate({ model, messages });
    expect(result.output).toEqual([blocks.text("OK.")]);
    expect(model.calls()).toBe(2);
  });

  it("consumes steps in order and names the step count when they run out", async () => {
    const model = scriptedAdapter(["first", "second"]);
    expect((await generate({ model, messages })).output).toEqual([blocks.text("first")]);
    expect((await generate({ model, messages })).output).toEqual([blocks.text("second")]);
    const exhausted = generate({ model, messages });
    await expect(exhausted).rejects.toBeInstanceOf(ScriptExhaustedError);
    await expect(exhausted).rejects.toThrow("the script has 2 step(s) and model call 3 has none");
  });

  it("answers past the end with the last step under repeatLast", async () => {
    const model = scriptedAdapter(["first", "again"], { repeatLast: true });
    for (let call = 0; call < 3; call++) await generate({ model, messages });
    expect((await generate({ model, messages })).output).toEqual([blocks.text("again")]);
  });

  it("scripts tool calls with default and explicit ids on send", async () => {
    const model = scriptedAdapter([
      {
        text: "Looking.",
        toolCalls: [
          { name: "search", input: { query: "spans" } },
          { name: "submit", id: "tc-submit" },
        ],
      },
    ]);
    const result = await generate({ model, messages });
    expect(result.stopReason).toBe("tool_use");
    expect(result.toolCalls).toEqual([
      { id: "call_0_0", name: "search", input: { query: "spans" } },
      { id: "tc-submit", name: "submit", input: {} },
    ]);
    expect(result.output).toEqual([
      blocks.text("Looking."),
      blocks.toolUse("call_0_0", "search", { query: "spans" }),
      blocks.toolUse("tc-submit", "submit", {}),
    ]);
  });

  it("streams tool calls as start/delta/end and reconstructs them", async () => {
    const model = scriptedAdapter([{ toolCalls: [{ name: "search", input: { query: "spans" } }] }]);
    const handle = generateStream({ model, messages });
    const types: string[] = [];
    for await (const delta of handle.stream) types.push(delta.type);
    expect(types).toEqual(
      expect.arrayContaining(["tool-call-start", "tool-call-delta", "tool-call-end"]),
    );
    const result = await handle.result;
    expect(result.stopReason).toBe("tool_use");
    expect(result.toolCalls).toEqual([
      { id: "call_0_0", name: "search", input: { query: "spans" } },
    ]);
  });

  it("streams one delta per scripted chunk", async () => {
    const handle = generateStream({
      model: scriptedAdapter([{ text: ["Lis", "bon ", "trip"] }]),
      messages,
    });
    const deltas: string[] = [];
    for await (const delta of handle.stream) {
      if (delta.type === "content-delta") deltas.push(delta.delta);
    }
    expect(deltas).toEqual(["Lis", "bon ", "trip"]);
    expect((await handle.result).output).toEqual([blocks.text("Lisbon trip")]);
  });

  it("holds the stream open after its chunks until aborted", async () => {
    const controller = new AbortController();
    const handle = generateStream({
      model: scriptedAdapter([{ text: ["partial ", "reply"], holdOpen: true }]),
      messages,
      signal: controller.signal,
    });
    const deltas: string[] = [];
    const drained = (async () => {
      for await (const delta of handle.stream) {
        if (delta.type !== "content-delta") continue;
        deltas.push(delta.delta);
        if (deltas.length === 2) controller.abort();
      }
    })();
    await expect(drained).rejects.toThrow("aborted");
    await expect(handle.result).rejects.toThrow("aborted");
    expect(deltas).toEqual(["partial ", "reply"]);
  });

  it("records every request it was asked to send", async () => {
    const model = scriptedAdapter(["a", "b"]);
    await generate({ model, messages });
    await generate({
      model,
      messages: [...messages, { role: "user", content: [blocks.text("again")] }],
    });
    expect(model.requests().map((request) => request.messages.length)).toEqual([1, 2]);
  });
});
