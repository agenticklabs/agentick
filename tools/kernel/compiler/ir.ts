import type { Context } from "../runtime/context.ts";
import type { ReadSet, Stores } from "../stores/index.ts";
import type { ToolDefinition } from "../tools/tool.ts";

export type IRNode =
  | { readonly kind: "system"; readonly text: string }
  | { readonly kind: "timeline" }
  | { readonly kind: "tool"; readonly tool: ToolDefinition }
  // TODO(kernel-3): knobs render their section and the knob_set tool.
  | { readonly kind: "knobs" };

export type RenderContext = Context & {
  readonly reads: ReadSet;
  readonly stores: Stores;
  readonly sessionId: string;
};

export interface Compiler {
  render(ctx: RenderContext): readonly IRNode[] | Promise<readonly IRNode[]>;
}

export const agent = (render: Compiler["render"]): Compiler => ({ render });

export const system = (text: string): IRNode => ({ kind: "system", text });
export const timeline = (): IRNode => ({ kind: "timeline" });
export const tool = (definition: ToolDefinition): IRNode => ({ kind: "tool", tool: definition });
export const knobs = (): IRNode => ({ kind: "knobs" });
