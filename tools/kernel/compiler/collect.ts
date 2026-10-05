import type { ModelMessage, ModelRequest } from "../model/adapter.ts";
import type { TimelineEntry } from "../stores/index.ts";
import type { ToolDefinition } from "../tools/tool.ts";
import type { IRNode, RenderContext } from "./ir.ts";

export interface Collected {
  readonly request: ModelRequest;
  readonly tools: ReadonlyMap<string, ToolDefinition>;
}

const roles: Record<TimelineEntry["kind"], ModelMessage["role"]> = {
  user: "user",
  assistant: "assistant",
  tool_result: "tool",
};

export async function collect(ir: readonly IRNode[], ctx: RenderContext): Promise<Collected> {
  const system: string[] = [];
  const messages: ModelMessage[] = [];
  const tools = new Map<string, ToolDefinition>();
  for (const node of ir) {
    if (node.kind === "system") system.push(node.text);
    if (node.kind === "tool") tools.set(node.tool.name, node.tool);
    if (node.kind === "timeline") {
      for (const entry of await ctx.stores.timeline.read(ctx.sessionId, ctx.reads)) {
        messages.push({ role: roles[entry.kind], content: entry.content });
      }
    }
  }
  const declarations = [...tools.values()].map(({ name, description, annotations }) =>
    annotations ? { name, description, annotations } : { name, description },
  );
  return { request: { system: system.join("\n\n"), messages, tools: declarations }, tools };
}
