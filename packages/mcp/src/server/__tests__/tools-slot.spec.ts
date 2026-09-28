/**
 * Tools-slot trichotomy — ADR 42 Slice 2 contract.
 *
 * The `tools` slot accepts three authoring patterns that all collapse
 * to the same internal `{registry, resolveHandler, filter, transforms}`
 * pair via `resolveToolsOption`:
 *
 *   1. `ToolDefinition[]` — array shorthand
 *   2. `{ tools: ToolDefinition[], filter?, transforms? }` — config object
 *      with inline tools
 *   3. `{ registry, resolveHandler, filter?, transforms? }` — low-level
 *      escape hatch (custom handler resolution / dynamic registries)
 *
 * Form B (a `Tools` instance via `use:`) is intentionally absent —
 * blocked on `DispatchInput.ctxOverride` spec evolution. See ADR 42
 * audit row.
 *
 * @verifiedBy ADR 42 Slice 2 + `McpServerToolsOptions` (config.ts)
 */

import { describe, expect, it } from "vitest";
import {
  createLog,
  createProgress,
  jsonSchema,
  McpServerConfigInvalid,
  type McpRequestContext,
  type ToolDeclaration,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { defineTool } from "@agentick/tool";

import { resolveToolsOption } from "../config.js";

const stringSchema = jsonSchema({ type: "object" });

function decl(name: string, handlerRef: string): ToolDeclaration {
  return {
    id: name,
    name,
    description: `desc:${name}`,
    inputSchema: stringSchema,
    exposure: ["model"],
    handlerRef,
  };
}

describe("resolveToolsOption — form A: ToolDefinition[] shorthand", () => {
  it("builds registry from declarations + resolver from handlers", async () => {
    const echo = defineTool({
      name: "echo",
      description: "echo",
      handler: async () => [blocks.text("ok")],
    });
    const resolved = resolveToolsOption([echo]);
    expect(resolved.registry.list()).toEqual([echo.declaration]);
    expect(resolved.filter).toBeNull();
    expect(resolved.transforms).toEqual([]);

    const handler = resolved.resolveHandler(echo.declaration.handlerRef!);
    expect(handler).not.toBeNull();
    const result = await handler!({}, fakeCtx());
    // Post-#171d.3: handler invocation returns a discriminated union
    // — `inline` for plain ContentBlock[] returns, `task` for
    // Pattern B TaskHandle returns. echo is inline by construction.
    expect(result.kind).toBe("inline");
    if (result.kind === "inline") {
      expect(result.content).toEqual([blocks.text("ok")]);
    }
  });

  it("ADR 70 — string return normalizes to one inline text block", async () => {
    const t = defineTool({
      name: "greet",
      description: "greet",
      handler: async () => "hi there",
    });
    const resolved = resolveToolsOption([t]);
    const result = await resolved.resolveHandler(t.declaration.handlerRef!)!({}, fakeCtx());
    expect(result.kind).toBe("inline");
    if (result.kind === "inline") {
      expect(result.content).toEqual([blocks.text("hi there")]);
      expect(result.structuredContent).toBeUndefined();
      expect(result.isError).toBeUndefined();
    }
  });

  it("ADR 70 — envelope return threads structuredContent + isError onto the inline result (→ CallToolResult)", async () => {
    const t = defineTool({
      name: "weather",
      description: "weather",
      handler: async () => ({
        content: "72F, clear",
        structuredContent: { tempF: 72 },
        isError: true,
      }),
    });
    const resolved = resolveToolsOption([t]);
    const result = await resolved.resolveHandler(t.declaration.handlerRef!)!({}, fakeCtx());
    expect(result.kind).toBe("inline");
    if (result.kind === "inline") {
      expect(result.content).toEqual([blocks.text("72F, clear")]);
      expect(result.structuredContent).toEqual({ tempF: 72 });
      expect(result.isError).toBe(true);
    }
  });

  it("returns null for unknown handlerRef", () => {
    const t = defineTool({
      name: "x",
      description: "x",
      handler: async () => [],
    });
    const resolved = resolveToolsOption([t]);
    expect(resolved.resolveHandler("nonexistent.ref")).toBeNull();
  });

  it("rejects non-ToolDefinition entries", () => {
    expect(() =>
      resolveToolsOption([{ name: "bare" } as unknown as ReturnType<typeof defineTool>]),
    ).toThrow(McpServerConfigInvalid);
  });
});

describe("resolveToolsOption — form C: config object with inline tools", () => {
  it("accepts tools + filter + transforms", () => {
    const t = defineTool({
      name: "x",
      description: "x",
      handler: async () => [],
    });
    const filter = (): boolean => true;
    const resolved = resolveToolsOption({ tools: [t], filter });
    expect(resolved.registry.list()).toEqual([t.declaration]);
    expect(resolved.filter).toBe(filter);
  });

  it("rejects an empty config (no source)", () => {
    expect(() => resolveToolsOption({} as never)).toThrow(McpServerConfigInvalid);
  });

  it("rejects mixed `tools` + `registry` authoring patterns", () => {
    const t = defineTool({ name: "x", description: "x", handler: async () => [] });
    expect(() =>
      resolveToolsOption({
        tools: [t],
        registry: [decl("y", "ref:y")],
        resolveHandler: () => null,
      }),
    ).toThrow(McpServerConfigInvalid);
  });
});

describe("resolveToolsOption — form C: low-level registry + resolveHandler", () => {
  it("passes through the canonical pair unchanged", async () => {
    const reg = [decl("a", "ref:a")];
    // Low-level resolver returns the Pattern-B-aware discriminated
    // union directly. Resolver can return `{kind:"task"}` from any
    // handler — Pattern B is available on this path too post-#171d.3
    // (the public ToolHandlerResolver shape covers both).
    const resolver = (ref: string) =>
      ref === "ref:a"
        ? async () => ({
            kind: "inline" as const,
            content: [blocks.text("alpha")],
          })
        : null;
    const resolved = resolveToolsOption({ registry: reg, resolveHandler: resolver });
    // Static arrays wrap as staticToolCatalog — reference equality no
    // longer holds (the catalog wraps a snapshot), but .list() returns
    // the equivalent declarations.
    expect(resolved.registry.list()).toEqual(reg);
    expect(resolved.resolveHandler).toBe(resolver); // No adapter — reference equality holds.
    const handler = resolved.resolveHandler("ref:a");
    expect(handler).not.toBeNull();
    const result = await handler!({}, fakeCtx());
    expect(result.kind).toBe("inline");
    if (result.kind === "inline") {
      expect(result.content).toEqual([blocks.text("alpha")]);
    }
    expect(resolved.resolveHandler("ref:unknown")).toBeNull();
  });

  it("rejects registry without resolveHandler", () => {
    expect(() => resolveToolsOption({ registry: [] } as never)).toThrow(McpServerConfigInvalid);
  });

  it("rejects resolveHandler without registry", () => {
    expect(() => resolveToolsOption({ resolveHandler: () => null } as never)).toThrow(
      McpServerConfigInvalid,
    );
  });
});

function fakeCtx(): McpRequestContext {
  return {
    toolCallId: "tc-1",
    signal: new AbortController().signal,
    task: "auto",
    transport: "mcp",
    setState: () => {},
    emit: () => {},
    log: createLog(() => {}),
    progress: createProgress(() => {}, "tc:test"),
    trace: (_n, fn) =>
      Promise.resolve(
        fn({ setAttribute() {}, setAttributes() {}, addEvent() {}, recordException() {} }),
      ),
    metrics: { count() {}, record() {}, gauge() {} },
    run: (<T>(_name: string, optsOrFn: unknown, maybeFn?: () => T | Promise<T>) =>
      Promise.resolve(
        (typeof optsOrFn === "function" ? optsOrFn : maybeFn)!(),
      )) as McpRequestContext["run"],
    runner: { runOperation: (op, body) => body(op.input) as never },
    mcp: {
      serverId: "srv:test",
      connectionId: "conn:test",
      transportKind: "in-memory",
      connectedAt: 0,
      user: null,
      clientInfo: null,
      clientCapabilities: null,
    },
    metadata: {},
  };
}
