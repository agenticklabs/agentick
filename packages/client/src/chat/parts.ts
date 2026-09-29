import type { ContentBlock } from "@agentick/spec";

import type { ChatPart } from "./types.js";

/** A non-tool block as a part. `tool_use` and `tool_result` are folded by the callers. */
export function blockToPart(block: ContentBlock): ChatPart {
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "reasoning":
      return { type: "reasoning", text: block.text };
    case "custom":
      return { type: "custom", tag: block.tag, content: block.content, attrs: block.attrs };
    default:
      return { type: "block", block };
  }
}

export function textOf(parts: readonly ChatPart[]): string {
  return parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}
