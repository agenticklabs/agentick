/**
 * Node builders for the content kinds the compiler owns. Each produces the
 * same intrinsic its React component lowers to.
 *
 * @see docs/site/specs/render-rule.md §5.1
 */

import type {
  AgentElement,
  AgentNodes,
  MessageTimelineEntry,
  SessionMessage,
  TimelineEntry,
} from "@agentick/spec";
import { element } from "@agentick/spec";

import type { SectionProps } from "./collect/contributors/section.js";

export function system(...children: AgentNodes[]): AgentElement {
  return element("message", { role: "system" }, ...children);
}

export function user(...children: AgentNodes[]): AgentElement {
  return element("message", { role: "user" }, ...children);
}

export function assistant(...children: AgentNodes[]): AgentElement {
  return element("message", { role: "assistant" }, ...children);
}

export function grounding(...children: AgentNodes[]): AgentElement {
  return element("message", { role: "grounding" }, element("section", {}, ...children));
}

export function section(options: SectionProps, ...children: AgentNodes[]): AgentElement {
  return element("section", { ...options }, ...children);
}

/** One `message` per message-kind timeline entry or session message; other entry kinds are skipped. */
export function messages(
  input: TimelineEntry | SessionMessage | readonly (TimelineEntry | SessionMessage)[],
): readonly AgentElement[] {
  const items: readonly (TimelineEntry | SessionMessage)[] = Array.isArray(input) ? input : [input];
  return items.flatMap((item) => {
    const message = isTimelineEntry(item)
      ? item.kind === "message"
        ? (item as MessageTimelineEntry).message
        : undefined
      : item;
    return message === undefined ? [] : [element("message", { ...message })];
  });
}

function isTimelineEntry(item: TimelineEntry | SessionMessage): item is TimelineEntry {
  return "kind" in item;
}
