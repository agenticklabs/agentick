import type {
  AgentContext,
  HookBridges,
  OperationCtx,
  RenderContext,
  TreeHandlerCtx,
} from "@agentick/spec";
import { isAgentContextContributor } from "@agentick/spec";

/**
 * One render's {@link AgentContext}: the core fields from the render context
 * and the session bridge, plus every member a bridge contributes. Given an
 * operation, its runtime facets land flat too ({@link TreeHandlerCtx}). A member
 * two sources define is an error, not a silent override.
 */
export function assembleAgentContext(
  bridges: HookBridges,
  renderContext: RenderContext,
): AgentContext;
export function assembleAgentContext(
  bridges: HookBridges,
  renderContext: RenderContext,
  operation: OperationCtx,
): TreeHandlerCtx;
export function assembleAgentContext(
  bridges: HookBridges,
  renderContext: RenderContext,
  operation?: OperationCtx,
): AgentContext {
  const ctx: Record<string, unknown> = {
    session: bridges.session,
    loop: bridges.loop,
    model: renderContext.activeModel,
    contextInfo: renderContext.contextInfo,
    responseFormat: renderContext.responseFormat,
    tools: renderContext.tools ?? [],
    bridges,
    renderContext,
  };
  const owners = new Map<string, string>();
  const claim = (source: object, owner: string): void => {
    for (const [member, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(source))) {
      if (member in ctx) {
        throw new Error(
          `AgentContext member "${member}" is contributed by ${owner} and already defined by ${owners.get(member) ?? "the compiler"}.`,
        );
      }
      Object.defineProperty(ctx, member, descriptor);
      owners.set(member, owner);
    }
  };
  for (const [slot, bridge] of Object.entries(bridges)) {
    if (isAgentContextContributor(bridge)) claim(bridge.agentContext(), `bridges.${slot}`);
  }
  if (operation !== undefined) claim(operation, "the operation");
  return ctx as unknown as AgentContext;
}
