/**
 * `withMCP({ narrate })` stamps `annotations.narrate` on each declaration as
 * given. What `buildTools` does with it is covered by
 * `packages/model/src/__tests__/narration-injection.spec.ts`.
 */

import { describe, expect, it } from "vitest";

import type { McpToolDescriptor } from "../../client/types.js";
import { mcpDeclaration } from "../with-mcp.js";

const TOOL: McpToolDescriptor = {
  name: "search",
  description: "Search the docs",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
};

describe("mcpDeclaration — narrate", () => {
  it("stamps annotations.narrate = false when narrate is false", () => {
    const decl = mcpDeclaration("sess", "srv", TOOL, "srv__search", false);
    expect(decl.annotations?.narrate).toBe(false);
  });

  it("leaves narrate unset when narrate is undefined, and stamps true when true", () => {
    const inherit = mcpDeclaration("sess", "srv", TOOL, "srv__search", undefined);
    expect(inherit.annotations?.narrate).toBeUndefined();

    const on = mcpDeclaration("sess", "srv", TOOL, "srv__search", true);
    expect(on.annotations?.narrate).toBe(true);
  });

  it("merges narrate:false WITHOUT clobbering a mapped taskSupport annotation", () => {
    const taskTool: McpToolDescriptor = {
      ...TOOL,
      execution: { taskSupport: "required" },
    };
    const decl = mcpDeclaration("sess", "srv", taskTool, "srv__search", false);
    expect(decl.annotations?.narrate).toBe(false);
    // `execution.taskSupport` → `annotations.taskSupport` survives the merge.
    expect(decl.annotations?.taskSupport).toBe("required");
  });

  it("preserves the tool's own advertised annotations alongside narrate:false", () => {
    const annotatedTool: McpToolDescriptor = {
      ...TOOL,
      annotations: { title: "Doc Search" },
    };
    const decl = mcpDeclaration("sess", "srv", annotatedTool, "srv__search", false);
    expect(decl.annotations?.narrate).toBe(false);
    expect(decl.annotations?.title).toBe("Doc Search");
  });
});
