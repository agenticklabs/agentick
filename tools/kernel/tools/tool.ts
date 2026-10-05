import type { Context } from "../runtime/context.ts";
import { operation } from "../runtime/operation.ts";
import { fields, OutputInvalid, validate, type Schema } from "../runtime/schema.ts";
import type { ToolAnnotations } from "../types/annotations.ts";
import { text, type ContentBlock } from "../types/content.ts";

export interface ToolFacet {
  /** The provider's tool_use id: stable across drives of the same call. */
  readonly callId: string;
  /** Memoized on the execution record under `tool:<tick>:<callId>:<id>`. */
  step<T>(id: string, fn: () => Promise<T>): Promise<T>;
}

export type ToolContext = Context & { readonly tool: ToolFacet };

export interface ToolDefinition<I = any, O = any> {
  readonly name: string;
  readonly description: string;
  readonly input: Schema<I>;
  readonly output: Schema<O>;
  readonly annotations?: ToolAnnotations;
  readonly handler: (input: I, ctx: ToolContext) => Promise<O>;
}

export class ToolDefinitionInvalid extends Error {
  override readonly name = "ToolDefinitionInvalid";
}

export function createTool<I, O>(definition: ToolDefinition<I, O>): ToolDefinition<I, O> {
  if (!definition.output) {
    throw new ToolDefinitionInvalid(`tool ${definition.name} has no output schema`);
  }
  return Object.freeze({ ...definition });
}

/** On resume, a call whose result is unknown runs again only if the tool says that is harmless. */
export const rerunnable = (tool: ToolDefinition | undefined): boolean =>
  tool?.annotations?.readOnlyHint === true || tool?.annotations?.idempotentHint === true;

export interface DispatchInput {
  readonly callId: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

export interface DispatchOutput {
  readonly content: readonly ContentBlock[];
  readonly isError?: boolean;
}

export const Tool = {
  Dispatch: operation("tool:dispatch", {
    input: fields<DispatchInput>({ callId: "string", name: "string", input: "object" }),
    output: fields<DispatchOutput>({ content: "array" }),
  }),
};

export class UnknownTool extends Error {
  override readonly name = "UnknownTool";
}

export async function executeTool(
  tool: ToolDefinition | undefined,
  call: DispatchInput,
  ctx: ToolContext,
): Promise<DispatchOutput> {
  if (!tool) throw new UnknownTool(`unknown tool: ${call.name}`);
  const input: unknown = await validate(tool.input, call.input);
  const output: unknown = await validate(
    tool.output,
    await tool.handler(input, ctx),
    OutputInvalid,
  );
  return { content: [text(typeof output === "string" ? output : JSON.stringify(output))] };
}
