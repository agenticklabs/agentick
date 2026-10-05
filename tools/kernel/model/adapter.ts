import type { ToolAnnotations } from "../types/annotations.ts";
import type { ContentBlock } from "../types/content.ts";
import type { UsageStats } from "../types/usage.ts";

export type ModelChunk =
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "tool_use_start"; readonly id: string; readonly name: string }
  | { readonly type: "tool_use_delta"; readonly id: string; readonly json: string }
  | {
      readonly type: "tool_use_complete";
      readonly id: string;
      readonly name: string;
      readonly input: Record<string, unknown>;
    }
  | { readonly type: "finish"; readonly usage: UsageStats; readonly stopReason: string };

export interface ToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly annotations?: ToolAnnotations;
}

export interface ModelMessage {
  readonly role: "user" | "assistant" | "tool";
  readonly content: readonly ContentBlock[];
}

export interface ModelRequest {
  readonly system: string;
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ToolDeclaration[];
}

export interface ModelAdapter {
  stream(request: ModelRequest, signal: AbortSignal): ReadableStream<ModelChunk>;
}
