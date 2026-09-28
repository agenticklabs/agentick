/**
 * `useToolBridge` — render-time access to the session's tool
 * registration bridge.
 *
 * Returns `undefined` when no `ToolBridge` is wired into HookBridges
 * (e.g., the compiler is running with stub bridges). `createTool`
 * components and `<Tool>` attach their mount's handler to it.
 */

import type { ToolBridge } from "@agentick/spec";
import { useBridges } from "../bridge-context.js";

export function useToolBridge(): ToolBridge | undefined {
  return useBridges().tools;
}
