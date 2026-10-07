import type { Parking } from "../loop/asks.ts";
import { Parked } from "../loop/step.ts";
import type { Context } from "../runtime/context.ts";
import { AgentickError, registerAgentickError } from "../runtime/errors.ts";
import { operation } from "../runtime/operation.ts";
import { OutputInvalid, validate, type Schema, type SchemaIssue } from "../runtime/schema.ts";
import {
  type ContentBlock,
  jsonSchema,
  type ToolAnnotations,
  ToolHandlerError,
  ToolNotFoundError,
  ToolValidationError,
} from "@agentick/spec";
import { text } from "@agentick/spec/blocks";

export interface ToolFacet {
  /** The provider's tool_use id: stable across drives of the same call. */
  readonly callId: string;
  /** Memoized on the execution record under `tool:<tick>:<callId>:<id>`. */
  step<T>(id: string, fn: () => Promise<T>): Promise<T>;
}

export type ToolContext = Context & Parking & { readonly tool: ToolFacet };

export interface ToolDefinition<I = any, O = any> {
  readonly name: string;
  readonly description: string;
  readonly input: Schema<I>;
  readonly output: Schema<O>;
  readonly annotations?: ToolAnnotations;
  readonly handler: (input: I, ctx: ToolContext) => Promise<O>;
}

export class ToolDefinitionInvalid extends AgentickError {
  readonly _tag = "ToolDefinitionInvalid" as const;
  readonly toolName: string;
  constructor(args: { readonly toolName: string }) {
    super(`tool ${args.toolName} has no output schema`);
    this.toolName = args.toolName;
  }
}
registerAgentickError("ToolDefinitionInvalid", ToolDefinitionInvalid);

/** Dispatch failures; a vetoed or invalid dispatch adds the procedure's own channel. */
export type ToolErrorChannel =
  | ToolNotFoundError
  | ToolValidationError
  | ToolHandlerError
  | OutputInvalid
  | Parked;

export function createTool<I, O>(definition: ToolDefinition<I, O>): ToolDefinition<I, O> {
  if (!definition.output) throw new ToolDefinitionInvalid({ toolName: definition.name });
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
    surface: "tool",
    input: jsonSchema<DispatchInput>({ type: "object", required: ["callId", "name", "input"] }),
    output: jsonSchema<DispatchOutput>({ type: "object", required: ["content"] }),
    errors: [ToolNotFoundError, ToolValidationError, ToolHandlerError, OutputInvalid, Parked],
  }),
};

const wireKey = (key: PropertyKey) => (typeof key === "symbol" ? String(key) : key);

/** v2's ToolValidationError carries wire-safe issues: a symbol path segment becomes its string. */
const wireIssue = ({ message, path }: SchemaIssue) => ({
  message,
  ...(path && {
    path: path.map((s) => (typeof s === "object" ? { key: wireKey(s.key) } : wireKey(s))),
  }),
});

/** A handler's own throw is a ToolHandlerError; the kernel's errors (Parked, OwnerClosed) pass through. */
export async function executeTool(
  tools: ReadonlyMap<string, ToolDefinition>,
  call: DispatchInput,
  ctx: ToolContext,
): Promise<DispatchOutput> {
  const toolName = call.name;
  const tool = tools.get(toolName);
  if (!tool) throw new ToolNotFoundError({ toolName, registered: [...tools.keys()] });
  const input = await validate(tool.input, call.input);
  if (input.kind === "failed") {
    throw new ToolValidationError({ toolName, issues: input.error.issues.map(wireIssue) });
  }
  const raw = await tool.handler(input.value, ctx).catch((cause: unknown) => {
    throw cause instanceof AgentickError ? cause : new ToolHandlerError({ toolName, cause });
  });
  const output = await validate(tool.output, raw);
  if (output.kind === "failed") throw new OutputInvalid(output.error);
  const value: unknown = output.value;
  return { content: [text(typeof value === "string" ? value : JSON.stringify(value))] };
}
