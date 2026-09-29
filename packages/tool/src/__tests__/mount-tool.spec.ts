import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ToolBridge, ToolHandler, Validator } from "@agentick/spec";
import { fakeToolHandlerCtx } from "../testing/index.js";

import { createTool } from "../create-tool.js";
import { mountTool } from "../mount-tool.js";

function spyBridge() {
  const entries = new Map<string, { handler: ToolHandler; validator?: Validator }>();
  const bridge: ToolBridge = {
    register: vi.fn((ref: string, handler: ToolHandler, validator?: Validator) => {
      entries.set(ref, { handler, ...(validator ? { validator } : {}) });
      return () => entries.delete(ref);
    }),
  };
  return { bridge, entries };
}

const echoTag = createTool<unknown, { tag: string }>({
  name: "echo_tag",
  description: "Echo the mount's tag.",
  handler: (_input, { use }) => use.tag,
});

const call = (handler: ToolHandler) => handler({}, { ctx: fakeToolHandlerCtx(), use: {} });

describe("mountTool", () => {
  it("two mounts of one definition get distinct handlerRefs and independent use", async () => {
    const { bridge, entries } = spyBridge();
    const [a, b] = [mountTool(), mountTool()];
    const declA = a.update({ tool: echoTag, use: { tag: "a" } });
    const declB = b.update({ tool: echoTag, use: { tag: "b" } });
    a.attach(bridge);
    b.attach(bridge);

    expect(declA.handlerRef).not.toBe(declB.handlerRef);
    expect(await call(entries.get(declA.handlerRef!)!.handler)).toBe("a");
    expect(await call(entries.get(declB.handlerRef!)!.handler)).toBe("b");
  });

  it("update() after attach swaps handler, validator and use without re-registering", async () => {
    const { bridge, entries } = spyBridge();
    const mount = mountTool();
    const first = createTool({
      name: "t",
      description: "first",
      inputSchema: z.object({ n: z.number() }),
      handler: ({ n }) => `first ${n}`,
    });
    const ref = mount.update({ tool: first, use: {} }).handlerRef!;
    mount.attach(bridge);
    const second = createTool({
      name: "t",
      description: "second",
      inputSchema: z.object({ s: z.string() }),
      handler: ({ s }) => `second ${s}`,
    });
    expect(mount.update({ tool: second, use: {} }).handlerRef).toBe(ref);

    const entry = entries.get(ref)!;
    expect(bridge.register).toHaveBeenCalledTimes(1);
    expect((await entry.validator!.validate({ s: "x" })).issues).toBeUndefined();
    expect((await entry.validator!.validate({ n: 1 })).issues).toBeDefined();
    expect(await entry.handler({ s: "x" }, { ctx: fakeToolHandlerCtx(), use: {} })).toBe(
      "second x",
    );
  });

  it("a client-handled tool yields no handlerRef and attach registers nothing", () => {
    const { bridge } = spyBridge();
    const mount = mountTool();
    const client = createTool({ name: "client_side", description: "Runs on the client." });
    expect(mount.update({ tool: client, use: {} }).handlerRef).toBeUndefined();
    mount.attach(bridge)();
    expect(bridge.register).not.toHaveBeenCalled();
  });

  it("unsubscribe removes this mount's ref and nothing else", () => {
    const { bridge, entries } = spyBridge();
    const [a, b] = [mountTool(), mountTool()];
    const refA = a.update({ tool: echoTag, use: { tag: "a" } }).handlerRef!;
    const refB = b.update({ tool: echoTag, use: { tag: "b" } }).handlerRef!;
    const releaseA = a.attach(bridge);
    b.attach(bridge);
    releaseA();
    expect([...entries.keys()]).toEqual([refB]);
    expect(entries.has(refA)).toBe(false);
  });
});

describe("applyToolOverrides (through mountTool.update)", () => {
  it("description/exposure replace; confirmation and narrate merge into annotations; name is untouched", () => {
    const message = () => "Sure?";
    const tool = createTool({
      name: "risky",
      description: "default",
      annotations: { timeout: 5 },
      handler: () => "ok",
    });
    const declaration = mountTool().update({
      tool,
      use: {},
      overrides: {
        description: "for this mount",
        exposure: ["dispatch"],
        requiresConfirmation: true,
        confirmationMessage: message,
        narrate: false,
      },
    });
    expect(declaration.name).toBe("risky");
    expect(declaration.description).toBe("for this mount");
    expect(declaration.exposure).toEqual(["dispatch"]);
    expect(declaration.annotations).toEqual({
      timeout: 5,
      requiresConfirmation: true,
      confirmationMessage: message,
      narrate: false,
    });
    expect(tool.declaration.description).toBe("default");
  });
});
