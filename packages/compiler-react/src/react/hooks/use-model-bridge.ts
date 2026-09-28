/**
 * `useModelBridge` — render-time access to the session's model
 * registration bridge.
 *
 * Returns `undefined` when no `ModelBridge` is wired into HookBridges
 * (e.g. the compiler is running with stub bridges, or the session
 * didn't wire per-tick model selection). The exact analogue of
 * {@link useToolBridge}.
 */

import type { ModelBridge } from "@agentick/spec";
import { useBridges } from "../bridge-context.js";

export function useModelBridge(): ModelBridge | undefined {
  return useBridges().models;
}
