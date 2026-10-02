/**
 * The reflection pass — one more turn of this session, with an extra
 * instruction at the end.
 *
 * Compaction, episodic memory, thread titling and post-mortem critique are the
 * same operation under different instructions: render the context the next tick
 * would send, append what you want thought about, and ask the session's own
 * model. Appending at the END is the whole trick — the prefix stays
 * byte-identical to the next tick's, so the provider reads it from cache
 * instead of charging for it again.
 *
 * That also makes the pass as rich as a real turn rather than a stripped
 * transcript: the model sees the system prompt, the grounding and the whole
 * conversation, because it IS the turn it would otherwise have taken. It does
 * NOT see the agent's tools — a model handed one reaches for it instead of
 * answering — and the terminal tool of a structured pass is the only exception.
 */

import type {
  ContentBlock,
  ExecutionTarget,
  ExecutorStream,
  LanguageModelExecutionResult,
  LanguageModelInput,
  LanguageModelMessage,
  LanguageModelParameters,
  OutputSpec,
  StandardSchemaV1,
  StructuredOutputCapture,
  ToolDeclaration,
  UsageStats,
} from "@agentick/spec";
import {
  DEFAULT_TERMINAL_TOOL_NAME,
  StructuredOutputIncomplete,
  TerminalToolNameCollision,
  resolveAutoStrategy,
  responseFormatDirective,
  terminalToolDeclaration,
  validateStructuredOutput,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { estimateTokens } from "@agentick/model";
import { omitUndefined } from "@agentick/utils";

export interface ReflectInput<T = unknown> {
  /** What to think about. Appended after everything the next tick would send. */
  readonly instructions: string | readonly ContentBlock[];
  /**
   * Ceiling on the reply. Also the denominator of any progress a caller reports.
   * An overlay on the request's parameters, not part of the cached prefix.
   */
  readonly maxOutputTokens?: number;
  readonly onDelta?: (d: { readonly text: string; readonly outputTokens: number }) => void;
  readonly signal?: AbortSignal;
  /**
   * The shape the answer must take — `SendInput.output`, same field, same
   * semantics. Validated onto {@link ReflectResult.data}; a schema that was
   * asked for and not met throws.
   */
  readonly output?: StandardSchemaV1<unknown, T>;
}

export interface ReflectResult<T = unknown> {
  readonly text: string;
  /** The tokens the call used. Absent when the provider reports none. */
  readonly usage?: UsageStats;
  /** The model that served the call, as on any model execution result. */
  readonly model?: LanguageModelExecutionResult["model"];
  /** {@link usage} priced at the serving model's declared rates; absent when it declares none. */
  readonly cost?: LanguageModelExecutionResult["cost"];
  /**
   * The cap was hit — the text stops mid-thought and should not be persisted.
   * {@link data} is absent even when a shape was asked for: half a terminal call
   * is not an answer.
   */
  readonly truncated: boolean;
  /**
   * The validated answer — `SendResult.data`, same field. Under the
   * terminal-tool strategy the answer IS the tool's arguments, so `text` is
   * routinely empty.
   */
  readonly data?: T;
}

const asBlocks = (instructions: string | readonly ContentBlock[]): readonly ContentBlock[] =>
  typeof instructions === "string" ? [blocks.text(instructions)] : instructions;

/**
 * Append the instruction as a final user turn, overlaying the pass's generation
 * parameters. A model answers an instruction in the generation seat; the same
 * text in a system position competes with the agent's own standing rules for
 * authority. The tool list is {@link reflectionRequest}'s call, not this one's.
 */
export function withInstruction(
  input: LanguageModelInput,
  instructions: string | readonly ContentBlock[],
  parameters?: Partial<LanguageModelParameters>,
): LanguageModelInput {
  const turn = { role: "user", content: asBlocks(instructions) } as LanguageModelMessage;
  const overlay = omitUndefined(parameters ?? {});
  return {
    ...input,
    messages: [...input.messages, turn],
    ...(Object.keys(overlay).length > 0 ? { parameters: { ...input.parameters, ...overlay } } : {}),
  };
}

/**
 * What a reflection shows the model and asks of it.
 *
 * `shown` is the tool list the session's last tick advertised. With no shape
 * asked for, the request is that tick's request and nothing else: the same
 * tools, no tool choice, no response format. That is the only form that reads
 * the tick's prefix from cache. A provider keys its cache on the tools and
 * their settings as well as the conversation, so adding a tool (even at the
 * tail), refusing calls, forcing one, or attaching a response schema each
 * re-bills the whole context. Measured on Gemini; Anthropic documents the same
 * for tools and tool choice. A caller that needs a shape and the cache asks
 * for it in the instruction and validates the text itself.
 *
 * `output` asks for a shape the provider enforces, as a structured tick does
 * (the terminal tool at the tail, its choice forced on the only tick there is,
 * or a response format). It alters the request, so it gives the cache up.
 */
export function reflectionRequest(
  input: Pick<ReflectInput, "maxOutputTokens" | "output">,
  target: ExecutionTarget,
  shown: readonly ToolDeclaration[] = [],
): {
  readonly spec?: OutputSpec;
  readonly tools: readonly ToolDeclaration[];
  readonly parameters: Partial<LanguageModelParameters>;
} {
  const spec: OutputSpec | undefined =
    input.output === undefined
      ? undefined
      : {
          toolName: DEFAULT_TERMINAL_TOOL_NAME,
          schema: input.output,
          strategy: resolveAutoStrategy(shown.length, target.capabilities),
        };
  if (spec?.strategy === "tool" && shown.some((tool) => tool.name === spec.toolName)) {
    throw new TerminalToolNameCollision({ toolName: spec.toolName });
  }
  return {
    ...(spec !== undefined ? { spec } : {}),
    tools: spec?.strategy === "tool" ? [...shown, terminalToolDeclaration(spec)] : shown,
    parameters: omitUndefined({
      maxOutputTokens: input.maxOutputTokens,
      responseFormat:
        spec?.strategy === "responseFormat" ? responseFormatDirective(spec) : undefined,
      toolChoice: spec?.strategy === "tool" ? ({ tool: spec.toolName } as const) : undefined,
    }),
  };
}

/** The validated answer, or the same two errors a structured `send` raises. */
export async function reflectionData(
  spec: OutputSpec,
  result: LanguageModelExecutionResult,
): Promise<unknown> {
  let capture: StructuredOutputCapture;
  if (spec.strategy === "tool") {
    const call = result.toolCalls?.find((c) => c.name === spec.toolName);
    if (call === undefined) {
      throw new StructuredOutputIncomplete({ toolName: spec.toolName, reason: "no_terminal_call" });
    }
    capture = { strategy: "tool", input: call.input };
  } else {
    capture = { strategy: "responseFormat", text: textOf(result.output) };
  }
  const validated = await validateStructuredOutput(spec.schema, capture);
  if ("error" in validated) throw validated.error;
  return validated.value;
}

export function textOf(blocks: readonly ContentBlock[]): string {
  return blocks
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("")
    .trim();
}

/**
 * Forward the stream to `onDelta` and return what `execute` would have.
 *
 * Most providers report `outputTokens` only when the message ends, so until one
 * arrives the count is estimated from the text — a bar that only moves at the
 * end is a spinner with extra steps.
 */
export async function forwardDeltas<T>(
  stream: ExecutorStream<T>,
  onDelta: NonNullable<ReflectInput["onDelta"]>,
): Promise<T> {
  let text = "";
  let reported: number | undefined;
  for await (const delta of stream) {
    if (delta.type === "content-delta") text += delta.delta;
    else if (delta.type === "usage" || delta.type === "message-end" || delta.type === "message") {
      reported = delta.usage.outputTokens;
    } else continue;
    onDelta({ text, outputTokens: reported ?? estimateTokens(text) });
  }
  return stream.result;
}
