import { TOOL_NARRATION_FIELD, type ContentBlock, type ToolPresentation } from "@agentick/spec";

import type { ToolCallPart, ToolCallResult, ToolCallState } from "./types.js";

const NARRATION_MAX_LENGTH = 200;
const LABEL_KEYS: readonly string[] = [
  "topic",
  "title",
  "description",
  "command",
  "path",
  "query",
  "name",
];
const LABEL_MAX_LENGTH = 80;

const isLabel = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= LABEL_MAX_LENGTH;

/** A short label read off a call's arguments: the first well-known key, then any short string. */
export function deriveLabel(
  input: Readonly<Record<string, unknown>> | undefined,
): string | undefined {
  if (input === undefined) return undefined;
  for (const key of LABEL_KEYS) {
    const value = input[key];
    if (isLabel(value)) return value;
  }
  return Object.values(input).find(isLabel);
}

/** The `text` payloads of text-bearing blocks, in order. */
export function textsOf(blocks: readonly ContentBlock[]): string[] {
  return blocks.flatMap((block) => {
    const text = (block as { readonly text?: unknown }).text;
    return typeof text === "string" && text.length > 0 ? [text] : [];
  });
}

export const TERMINAL_STATES: ReadonlySet<ToolCallState> = new Set([
  "succeeded",
  "failed",
  "vetoed",
  "aborted",
]);

export function blankCall(callId: string, name: string): ToolCallPart {
  return {
    type: "tool-call",
    callId,
    name,
    state: "pending",
    via: undefined,
    input: undefined,
    inputText: undefined,
    label: undefined,
    narration: undefined,
    presentation: undefined,
    result: undefined,
    durationMs: undefined,
    metadata: undefined,
    progress: undefined,
    spawnSessionId: undefined,
    children: undefined,
    approval: undefined,
    respond: undefined,
  };
}

function labelOf(part: ToolCallPart): string | undefined {
  return (
    part.presentation?.narration ??
    part.presentation?.summary ??
    part.narration ??
    deriveLabel(part.input)
  );
}

function relabel(part: ToolCallPart): ToolCallPart {
  return { ...part, label: labelOf(part) };
}

/** The call as announced: its arguments with the narration field split off. */
export function announce(
  part: ToolCallPart,
  name: string,
  rawInput: Readonly<Record<string, unknown>>,
): ToolCallPart {
  const { [TOOL_NARRATION_FIELD]: rawNarration, ...input } = rawInput;
  const narration =
    typeof rawNarration === "string" &&
    rawNarration.length > 0 &&
    rawNarration.length <= NARRATION_MAX_LENGTH
      ? rawNarration
      : undefined;
  return relabel({
    ...part,
    name,
    input,
    inputText: undefined,
    narration: narration ?? part.narration,
    state: part.state === "input-streaming" ? "pending" : part.state,
  });
}

export function present(
  part: ToolCallPart,
  presentation: ToolPresentation | undefined,
): ToolCallPart {
  return presentation === undefined ? part : relabel({ ...part, presentation });
}

export function toResult(content: readonly ContentBlock[], isError: boolean): ToolCallResult {
  return { content, text: textsOf(content).join("\n"), isError };
}

/** Unparseable argument JSON becomes `{ raw }`. */
export function parseArguments(json: string): Record<string, unknown> {
  if (json === "") return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { raw: json };
  } catch {
    return { raw: json };
  }
}

/** `internal` on a dispatch event or on a `tool_use` block's metadata. */
export const isInternalDispatch = (event: { readonly internal?: boolean }): boolean =>
  event.internal === true;

export const isInternalBlock = (block: {
  readonly metadata?: Readonly<Record<string, unknown>>;
}): boolean => block.metadata?.["internal"] === true;
