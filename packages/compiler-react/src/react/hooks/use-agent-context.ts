import { useContext } from "react";
import type { AgentContext } from "@agentick/spec";
import { AgentContextContext } from "../agent-context-context.js";

/** What this render reads: the same object a function root receives as `ctx`. */
export function useAgentContext(): AgentContext {
  const ctx = useContext(AgentContextContext);
  if (!ctx) {
    throw new Error(
      "useAgentContext (or a hook that reads it) called outside a compiler mount. " +
        "The compiler harness provides it on every render.",
    );
  }
  return ctx;
}
