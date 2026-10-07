import { describe, expect, it } from "vitest";
import { anything, schema } from "../../runtime/__tests__/fixtures.ts";
import { createTool, rerunnable, ToolDefinitionInvalid, type ToolDefinition } from "../tool.ts";
import { call, finish, say } from "../../model/scripted.ts";
import { setup } from "../../__conformance__/fixtures.ts";

describe("createTool", () => {
  it("construction throws without an output schema", () => {
    const missing = { name: "x", description: "x", input: anything, handler: async () => "" };
    expect(() => createTool(missing as unknown as ToolDefinition)).toThrow(ToolDefinitionInvalid);
  });

  it("returns a frozen definition", () => {
    const tool = createTool({
      name: "x",
      description: "x",
      input: anything,
      output: anything,
      handler: async () => "",
    });
    expect(Object.isFrozen(tool)).toBe(true);
  });

  it("only readOnlyHint or idempotentHint make a call rerunnable", () => {
    const base = {
      name: "x",
      description: "x",
      input: anything,
      output: anything,
      handler: async () => "",
    };
    expect(rerunnable(createTool(base))).toBe(false);
    expect(rerunnable(createTool({ ...base, annotations: { destructiveHint: false } }))).toBe(
      false,
    );
    expect(rerunnable(createTool({ ...base, annotations: { readOnlyHint: true } }))).toBe(true);
    expect(rerunnable(createTool({ ...base, annotations: { idempotentHint: true } }))).toBe(true);
    expect(rerunnable(undefined)).toBe(false);
  });
});

describe("tool dispatch", () => {
  const strict = (handler: ToolDefinition["handler"]) =>
    createTool({
      name: "count",
      description: "count",
      input: schema((v): v is { n: number } => typeof (v as { n?: unknown }).n === "number"),
      output: schema((v): v is number => typeof v === "number"),
      handler,
    });

  it("input that fails the tool's schema never reaches the handler and comes back as an error result", async () => {
    let ran = false;
    const { session } = await setup({
      turns: [
        [...call("c1", "count", { n: "one" }), finish("tool_use")],
        [say("ok"), finish()],
      ],
      tools: [strict(async () => ((ran = true), 1))],
    });
    const result = await (await session.send({ messages: "go" })).result;
    expect(ran).toBe(false);
    expect(result.toolResults[0]).toMatchObject({
      isError: true,
      content: [
        { text: expect.stringMatching(/^ToolValidationError: tool count validation failed/) },
      ],
    });
  });

  it("output that fails the tool's schema comes back as an OutputInvalid error result", async () => {
    const { session } = await setup({
      turns: [
        [...call("c1", "count", { n: 1 }), finish("tool_use")],
        [say("ok"), finish()],
      ],
      tools: [strict(async () => "not a number")],
    });
    const result = await (await session.send({ messages: "go" })).result;
    expect(result.toolResults[0]).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/^OutputInvalid/) }],
    });
  });

  it("a call to a tool the render did not declare comes back as a ToolNotFoundError error result", async () => {
    const { session } = await setup({
      turns: [
        [...call("c1", "ghost"), finish("tool_use")],
        [say("ok"), finish()],
      ],
    });
    const result = await (await session.send({ messages: "go" })).result;
    expect(result.toolResults[0]).toMatchObject({
      isError: true,
      content: [{ text: "ToolNotFoundError: tool ghost not found" }],
    });
  });

  it("ctx.run in a handler journals a tool:run op parented under the dispatch", async () => {
    const { host, session } = await setup({
      turns: [
        [...call("c1", "lookup", {}), finish("tool_use")],
        [say("ok"), finish()],
      ],
      tools: [
        createTool({
          name: "lookup",
          description: "lookup",
          input: anything,
          output: anything,
          handler: (_input, ctx) => ctx.run("fetch", { input: { q: 1 } }, async () => "row"),
        }),
      ],
    });
    const result = await (await session.send({ messages: "go" })).result;
    expect(result.toolResults[0]).toMatchObject({ content: [{ text: "row" }] });
    const [dispatch] = host.substrate.journal.read({ prefix: "tool:dispatch" });
    const [run] = host.substrate.journal.read({ prefix: "tool:run:fetch" });
    expect(run).toMatchObject({
      op: { parentId: dispatch!.op.id },
      executionId: result.executionId,
      outcome: { kind: "succeeded", value: "row" },
    });
  });
});
