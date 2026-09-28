/**
 * The builders as agentick JSX components (`jsxImportSource: "agentick"`).
 *
 * @see docs/site/specs/jsx-runtime.md §4
 */

import type { AgentDeferred, AgentElement, AgentNodes } from "@agentick/spec";
import { element } from "@agentick/spec";

import type { MessageProps } from "./collect/contributors/message.js";
import type { SectionProps } from "./collect/contributors/section.js";
import { assistant, grounding, model, section, system, user, type ModelOptions } from "./nodes.js";

interface ChildrenProps {
  readonly children?: AgentNodes;
}

export function System({ children }: ChildrenProps): AgentElement {
  return system(children);
}

export function User({ children }: ChildrenProps): AgentElement {
  return user(children);
}

export function Assistant({ children }: ChildrenProps): AgentElement {
  return assistant(children);
}

export function Grounding({ children }: ChildrenProps): AgentElement {
  return grounding(children);
}

export function Section({ children, ...options }: SectionProps & ChildrenProps): AgentElement {
  return section(options, children);
}

export function Message({ children, ...props }: MessageProps & ChildrenProps): AgentElement {
  return element("message", props, children);
}

export function Model(props: ModelOptions): AgentDeferred {
  return model(props);
}
