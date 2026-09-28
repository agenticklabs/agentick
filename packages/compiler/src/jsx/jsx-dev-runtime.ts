import type { AgentNode } from "@agentick/spec";

import { jsx } from "./jsx-runtime.js";

export { Fragment, type JSX } from "./jsx-runtime.js";

export function jsxDEV(
  type: Parameters<typeof jsx>[0],
  props: Parameters<typeof jsx>[1],
  key?: string,
): AgentNode {
  return jsx(type, props, key);
}
