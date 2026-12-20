/**
 * `psychoscriptRuntimeInstance()` — the session-blind {@link psychoscriptRuntime} provider
 * resolved to a live {@link Runtime}, for tests and probes that drive the engine directly rather
 * than through a session. The peer of code-secure-exec's `isolateRuntimeInstance`.
 */

import type { Runtime } from "@agentick/code";

import type { PsychoscriptConfig } from "../capabilities.js";
import { psychoscriptRuntime } from "../runtime.js";

export function psychoscriptRuntimeInstance(config: PsychoscriptConfig = {}): Runtime {
  return psychoscriptRuntime(config).resolve();
}
