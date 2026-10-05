import type { TextBlock } from "./spec/content-blocks.ts";

export type {
  ContentBlock,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
} from "./spec/content-blocks.ts";

export const text = (value: string): TextBlock => ({ type: "text", text: value });
