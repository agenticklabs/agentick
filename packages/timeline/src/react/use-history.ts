import type { AgentHistory } from "../augment.js";
import { useAgentContext } from "@agentick/compiler-react";

import { useTimeline } from "./use-timeline.js";

/** `ctx.history` in a function root. The subscription re-renders the caller when the timeline changes. */
export function useHistory(): AgentHistory {
  useTimeline();
  return useAgentContext().history;
}
