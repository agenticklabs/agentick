import { describe, expect, it } from "vitest";
import type { ToolHandlerCtx, ToolRegistration } from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import { createTestHarness } from "../testing/index.js";

function probeReg(name = "probe"): ToolRegistration {
  return {
    declaration: {
      id: name,
      name,
      description: "probe ctx",
      inputSchema: jsonSchema({ type: "object" }),
      exposure: ["model", "dispatch"],
    },
    handlerRef: `h.${name}`,
    binding: { scope: "runtime" },
  };
}

describe("ToolExecutorHarness — ctxProviders", () => {
  it("surfaces each provided value as a top-level ctx field", async () => {
    const injected = { tag: "the-bridge" };
    let seen: ToolHandlerCtx | undefined;
    const { harness } = await createTestHarness({
      tools: [probeReg()],
      ctxProviders: { sandbox: () => injected },
      handlers: [
        {
          handlerRef: "h.probe",
          handler: async (_input, { ctx }) => {
            seen = ctx;
            return [blocks.text("ok")];
          },
        },
      ],
    });

    const result = await harness.dispatch({
      toolCallId: "c1",
      name: "probe",
      input: {},
      context: { via: "dispatch" },
    });

    expect(result.isError ?? false).toBe(false);
    expect((seen as unknown as { sandbox: unknown }).sandbox).toBe(injected);
  });

  it("resolves per dispatch, so a value born after construction reaches the handler", async () => {
    let late: { generation: number } | undefined;
    const { harness } = await createTestHarness({
      tools: [probeReg()],
      ctxProviders: { sandbox: () => late },
      handlers: [
        {
          handlerRef: "h.probe",
          handler: async (_input, { ctx }) => {
            const s = (ctx as unknown as { sandbox?: { generation: number } }).sandbox;
            return [blocks.text(s === undefined ? "absent" : String(s.generation))];
          },
        },
      ],
    });

    const first = await harness.dispatch({
      toolCallId: "c1",
      name: "probe",
      input: {},
      context: { via: "dispatch" },
    });
    expect(first.content).toEqual([blocks.text("absent")]);

    late = { generation: 2 };

    const second = await harness.dispatch({
      toolCallId: "c2",
      name: "probe",
      input: {},
      context: { via: "dispatch" },
    });
    expect(second.content).toEqual([blocks.text("2")]);
  });

  it("omits a slot whose provider resolves undefined", async () => {
    let seen: ToolHandlerCtx | undefined;
    const { harness } = await createTestHarness({
      tools: [probeReg()],
      ctxProviders: { sandbox: () => undefined },
      handlers: [
        {
          handlerRef: "h.probe",
          handler: async (_input, { ctx }) => {
            seen = ctx;
            return [blocks.text("ok")];
          },
        },
      ],
    });

    await harness.dispatch({
      toolCallId: "c1",
      name: "probe",
      input: {},
      context: { via: "dispatch" },
    });

    expect(Object.keys(seen as object)).not.toContain("sandbox");
  });

  it("leaves slots undefined when nothing is provided", async () => {
    let seen: ToolHandlerCtx | undefined;
    const { harness } = await createTestHarness({
      tools: [probeReg()],
      handlers: [
        {
          handlerRef: "h.probe",
          handler: async (_input, { ctx }) => {
            seen = ctx;
            return [blocks.text("ok")];
          },
        },
      ],
    });

    await harness.dispatch({
      toolCallId: "c1",
      name: "probe",
      input: {},
      context: { via: "dispatch" },
    });

    expect((seen as unknown as { sandbox?: unknown }).sandbox).toBeUndefined();
  });

  it("never lets a provided slot shadow a universal ctx field", async () => {
    let seen: ToolHandlerCtx | undefined;
    const { harness } = await createTestHarness({
      tools: [probeReg()],
      ctxProviders: {
        toolCallId: () => "HIJACKED",
        transport: () => "mcp",
      },
      handlers: [
        {
          handlerRef: "h.probe",
          handler: async (_input, { ctx }) => {
            seen = ctx;
            return [blocks.text("ok")];
          },
        },
      ],
    });

    await harness.dispatch({
      toolCallId: "real-id",
      name: "probe",
      input: {},
      context: { via: "dispatch" },
    });

    expect(seen?.toolCallId).toBe("real-id");
    expect(seen?.transport).toBe("in-process");
  });
});
