/**
 * What the isolate can be held to.
 *
 * Unlike the host engine — where `memoryMb` depends on whether the running
 * engine honors a heap flag — a V8 isolate ALWAYS carries a memory ceiling, so
 * `timeMs` (the `script.run` timeout, then a watchdog once the program awaits),
 * `memoryMb` (the isolate's `memoryLimit`) and `outputBytes` (cut as it is written)
 * are all genuinely enforced.
 */

import type { CodeBudgetKey, CodeCapabilities } from "@agentick/code";

import type { IsolateLanguage } from "./language.js";

/** The isolate's heap ceiling when a context sets no `memoryMb` budget. */
export const DEFAULT_MEMORY_LIMIT_MB = 128;

export interface SecureExecConfig {
  /**
   * What programs are written in. Default `"javascript"`. `"typescript"` STRIPS
   * types rather than checking them; see the README on checking before running.
   */
  readonly language?: IsolateLanguage;
  /**
   * The isolate's heap ceiling, in MB, for contexts that set no `memoryMb`
   * budget. Default {@link DEFAULT_MEMORY_LIMIT_MB}. A per-context `memoryMb`
   * budget overrides it.
   */
  readonly memoryLimitMb?: number;
}

const ENFORCES: readonly CodeBudgetKey[] = ["timeMs", "memoryMb", "outputBytes"];

export function isolateCapabilities(config: SecureExecConfig = {}): CodeCapabilities {
  return {
    name: `isolate${config.language === "typescript" ? "+ts" : ""}`,
    enforces: ENFORCES,
    persistentContext: true,
  };
}
