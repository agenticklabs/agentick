import {
  SPEC_VERSION,
  type MessageEntry,
  type RenderedTree,
  type SpecConfig,
  type TimelineEntry,
  type ToolDeclaration,
} from "@agentick/spec";
import { text } from "@agentick/spec/blocks";
import type { ToolDefinition } from "../tools/tool.ts";
import type { IRNode } from "./ir.ts";

export interface Collected {
  /** The compiled context, declarations and config: what the model projection consumes. */
  readonly tree: RenderedTree;
  readonly tools: ReadonlyMap<string, ToolDefinition>;
}

export function collect(ir: readonly IRNode[]): Collected {
  const entries: MessageEntry[] = [];
  const system: MessageEntry[] = [];
  const tools = new Map<string, ToolDefinition>();
  let config: SpecConfig | undefined;
  for (const node of ir) {
    if (node.kind === "system")
      system.push({ kind: "message", role: "system", content: [text(node.text)] });
    if (node.kind === "entry") entries.push(...lower(node.entry));
    if (node.kind === "tool") tools.set(node.tool.name, node.tool);
    if (node.kind === "model") config = { ...config, ...node.settings };
  }
  entries.splice(0, 0, ...system);
  const declarations = { tools: [...tools.values()].map(declare) };
  const tree: RenderedTree = {
    specVersion: SPEC_VERSION,
    context: { entries },
    declarations,
    ...(config ? { config } : {}),
  };
  return { tree, tools };
}

/** Observer entries and boundaries have no model-facing form. */
const lower = (entry: TimelineEntry): readonly MessageEntry[] => {
  if (entry.kind !== "message" || entry.visibility === "observer") return [];
  const { id, role, content, metadata } = entry.message;
  return [{ kind: "message", id, role, content, ...(metadata ? { metadata } : {}) }];
};

const declare = ({
  name,
  description,
  input,
  output,
  annotations,
}: ToolDefinition): ToolDeclaration => ({
  id: name,
  name,
  description,
  inputSchema: input,
  outputSchema: output,
  exposure: ["model"],
  ...(annotations ? { annotations } : {}),
});
