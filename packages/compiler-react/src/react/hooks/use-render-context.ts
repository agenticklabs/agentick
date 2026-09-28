import type { RenderContext } from "@agentick/spec";
import { useAgentContext } from "./use-agent-context.js";

/**
 * `useRenderContext` — read the current render's {@link RenderContext}
 * envelope (ADR 55): the augmentable bag of per-render facts (window
 * today; active model / budget / principal via augmented slots) the tree
 * reads synchronously while producing the IR.
 *
 * Returns an empty object when the session supplied none. The envelope is
 * `useAgentContext().renderContext`.
 */
export function useRenderContext(): RenderContext {
  return useAgentContext().renderContext;
}
