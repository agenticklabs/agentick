/**
 * What an agent reads at render, whatever compiler renders it: a function
 * root receives it as `ctx`, React reads it through `useAgentContext()`.
 *
 * Packages add members by augmenting {@link AgentContext} and implementing
 * {@link AgentContextContributor} on their bridge.
 */

import type { ReconcileDiagnostic } from "../data/compiler-diagnostics.js";
import type { OperationCtx } from "../data/runtime-context.js";
import type { ToolHandlerCtxExtensions } from "../data/tool-handler.js";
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
 * the event fires, the session's provided slots as a tool handler sees them, and
 * the operation's runtime facets, merged flat.
 */
export type TreeHandlerCtx = Omit<AgentContext, keyof ToolHandlerCtxExtensions> &
  ToolHandlerCtxExtensions &
  OperationCtx;

/** One render attempt. What contributors record in it applies only if the render commits. */
export interface RenderPass {
  /** `owner`'s record for this pass, created on first use. */
  record<T>(owner: object, create: () => T): T;
  report(diagnostic: ReconcileDiagnostic): void;
}

export interface AgentContextContributor {
  /** Members a render reads; given the render's pass, they record declarations into it. */
  agentContext(pass?: RenderPass): object;
  /** Applies what a committed render recorded. */
  commitRender?(pass: RenderPass): void;
}

export function isAgentContextContributor(bridge: unknown): bridge is AgentContextContributor {
  return (
    typeof bridge === "object" &&
    bridge !== null &&
    typeof (bridge as { agentContext?: unknown }).agentContext === "function"
  );
}
