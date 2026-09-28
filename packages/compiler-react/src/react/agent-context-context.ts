import { createContext } from "react";
import type { AgentContext } from "@agentick/spec";

/** The base-assembled {@link AgentContext} for the current render. */
export const AgentContextContext = createContext<AgentContext | null>(null);
AgentContextContext.displayName = "AgentickAgentContext";
