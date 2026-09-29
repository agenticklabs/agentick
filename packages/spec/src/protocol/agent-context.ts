/**
 * What an agent reads at render, whatever compiler renders it: a function
 * root receives it as `ctx`, React reads it through `useAgentContext()`.
 *
 * Packages add members by augmenting {@link AgentContext} and implementing
 * {@link AgentContextContributor} on their bridge.
 */

import type { OperationCtx } from "../data/runtime-context.js";
import type { HookBridges, LoopBridge, SessionBridge } from "./hook-bridges.js";
import type { RenderContext } from "./render-context.js";
import type { ToolInfo } from "./tool-executor.js";

export interface AgentContext {
  readonly session: SessionBridge;
  readonly loop: LoopBridge;
  readonly model: RenderContext["activeModel"];
  readonly contextInfo: RenderContext["contextInfo"];
  readonly responseFormat: RenderContext["responseFormat"];
  readonly tools: readonly ToolInfo[];
  readonly bridges: HookBridges;
  /** The whole envelope, augmented slots included. */
  readonly renderContext: RenderContext;
}

/**
 * What a tree observer or interceptor receives: the agent context assembled when
 * the event fires, merged flat with the operation's runtime facets. A member both
 * define is an error.
 */
export type TreeHandlerCtx = AgentContext & OperationCtx;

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
