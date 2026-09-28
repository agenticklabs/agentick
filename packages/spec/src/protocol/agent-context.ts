/**
 * What an agent reads at render, whatever compiler renders it: a function
 * root receives it as `ctx`, React reads it through `useAgentContext()`.
 *
 * Packages add members by augmenting {@link AgentContext} and implementing
 * {@link AgentContextContributor} on their bridge.
 *
 * @see docs/site/specs/render-rule.md §3.1
 */

import type { HookBridges, SessionBridge } from "./hook-bridges.js";
import type { RenderContext } from "./render-context.js";
import type { ToolInfo } from "./tool-executor.js";

export interface AgentContext {
  readonly session: SessionBridge;
  readonly model: RenderContext["activeModel"];
  readonly contextInfo: RenderContext["contextInfo"];
  readonly responseFormat: RenderContext["responseFormat"];
  readonly tools: readonly ToolInfo[];
  readonly bridges: HookBridges;
  /** The whole envelope, augmented slots included. */
  readonly renderContext: RenderContext;
}

export interface AgentContextContributor {
  agentContext(): object;
}

export function isAgentContextContributor(bridge: unknown): bridge is AgentContextContributor {
  return (
    typeof bridge === "object" &&
    bridge !== null &&
    typeof (bridge as { agentContext?: unknown }).agentContext === "function"
  );
}
