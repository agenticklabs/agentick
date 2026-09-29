import type { AgentContext, HookBridges, RenderContext } from "@agentick/spec";
import { isAgentContextContributor } from "@agentick/spec";

/**
 * One render's {@link AgentContext}: the core fields from the render context
 * and the session bridge, plus every member a bridge contributes. A member two
 * sources define is an error, not a silent override.
 */
export function assembleAgentContext(
  bridges: HookBridges,
  renderContext: RenderContext,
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
  for (const [slot, bridge] of Object.entries(bridges)) {
    if (!isAgentContextContributor(bridge)) continue;
    for (const [member, value] of Object.entries(bridge.agentContext())) {
      if (member in ctx) {
        throw new Error(
          `AgentContext member "${member}" is contributed by bridges.${slot} and already defined by ${owners.get(member) ?? "the compiler"}.`,
        );
      }
      ctx[member] = value;
      owners.set(member, `bridges.${slot}`);
    }
  }
  return ctx as unknown as AgentContext;
}
