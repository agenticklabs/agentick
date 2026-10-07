import type {
  AgentContext,
  CtxProviders,
  HookBridges,
  OperationCtx,
  RenderContext,
  RenderPass,
  TreeHandlerCtx,
} from "@agentick/spec";
import { isAgentContextContributor } from "@agentick/spec";

/**
 * One render's {@link AgentContext}: the core fields from the render context
 * and the session bridge, plus every member a bridge contributes. Given the
 * render's pass, contributed members record their declarations into it.
 */
export function assembleAgentContext(
  bridges: HookBridges,
  renderContext: RenderContext,
  pass?: RenderPass,
): AgentContext {
  return assemble(bridges, renderContext, pass).ctx as unknown as AgentContext;
}

/**
 * The handler ctx ({@link TreeHandlerCtx}): the agent context plus the
 * session's provided slots, resolved now, and the operation's runtime facets.
 * A provided slot replaces the render member a bridge contributed under its
 * name (`state`); any other member two sources define is an error, not a
 * silent override.
 */
export function assembleHandlerCtx(
  bridges: HookBridges,
  renderContext: RenderContext,
  operation: OperationCtx,
  ctxProviders: CtxProviders = {},
): TreeHandlerCtx {
  const { ctx, owners, claim } = assemble(bridges, renderContext, undefined);
  for (const [slot, resolve] of Object.entries(ctxProviders)) {
    if (owners.get(slot)?.startsWith("bridges.")) {
      delete ctx[slot];
      owners.delete(slot);
    }
    const value = resolve(operation);
    if (value !== undefined) claim({ [slot]: value }, `the provided slot "${slot}"`);
  }
  claim(operation, "the operation");
  return ctx as unknown as TreeHandlerCtx;
}

function assemble(
  bridges: HookBridges,
  renderContext: RenderContext,
  pass: RenderPass | undefined,
) {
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
    if (isAgentContextContributor(bridge)) claim(bridge.agentContext(pass), `bridges.${slot}`);
  }
  return { ctx, owners, claim };
}
