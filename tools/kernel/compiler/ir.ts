import type { SessionMessage, SpecConfig, TimelineEntry } from "@agentick/spec";
import type { Context } from "../runtime/context.ts";
import type { ReadSet, StoredEntry, Stores } from "../stores/index.ts";
import type { ToolDefinition } from "../tools/tool.ts";

export type IRNode =
  | { readonly kind: "system"; readonly text: string }
  | { readonly kind: "entry"; readonly entry: TimelineEntry }
  | { readonly kind: "tool"; readonly tool: ToolDefinition }
  | { readonly kind: "model"; readonly settings: SpecConfig }
  // TODO(kernel-3): knobs render their section and the knob_set tool.
  | { readonly kind: "knobs" };

/** A node the render pass resolves in place, against the pass's context. */
export interface Deferred {
  readonly kind: "deferred";
  resolve(ctx: RenderContext): readonly AgentNode[];
}

export type AgentNode = IRNode | Deferred;

export type RenderContext = Context & {
  readonly reads: ReadSet;
  readonly stores: Stores;
  readonly sessionId: string;
  readonly timeline: { read(): readonly StoredEntry[] };
};

export interface Compiler {
  render(ctx: RenderContext): readonly AgentNode[] | Promise<readonly AgentNode[]>;
}

export const agent = (render: Compiler["render"]): Compiler => ({ render });

export const system = (text: string): IRNode => ({ kind: "system", text });
export const entry = (entry: TimelineEntry): IRNode => ({ kind: "entry", entry });
export const message = (message: SessionMessage): IRNode => entry({ kind: "message", message });
export const tool = (definition: ToolDefinition): IRNode => ({ kind: "tool", tool: definition });
/** Generation settings; the last one in render order answers. */
export const model = (settings: SpecConfig): IRNode => ({ kind: "model", settings });
export const knobs = (): IRNode => ({ kind: "knobs" });
export const deferred = (resolve: Deferred["resolve"]): Deferred => ({ kind: "deferred", resolve });

/** Places the conversation where it appears: every entry but `visibility: "log"`. */
export const timeline = (): Deferred =>
  deferred((ctx) => ctx.timeline.read().filter(placeable).map(entry));

const placeable = (e: TimelineEntry) => e.kind !== "message" || e.visibility !== "log";

export const resolve = (nodes: readonly AgentNode[], ctx: RenderContext): readonly IRNode[] =>
  nodes.flatMap((node) => (node.kind === "deferred" ? resolve(node.resolve(ctx), ctx) : [node]));
