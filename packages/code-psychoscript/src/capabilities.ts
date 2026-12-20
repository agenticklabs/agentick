/**
 * What psychoscript can be held to.
 *
 * `timeMs` is psychoscript's `timeoutMs`, checked between VM steps, so a busy loop is stopped as
 * surely as a slow binding. `outputBytes` is enforced HERE, on the host side of the program's
 * `console`, and not by psychoscript's own `maxOutputBytes`, which cuts the returned value along
 * with the logs. psychoscript has no memory ceiling, so `memoryMb` is not declared.
 */

import type { CodeBudgetKey, CodeCapabilities } from "@agentick/code";

export type PsychoscriptLanguage = "javascript" | "typescript";

export interface PsychoscriptConfig {
  /**
   * What programs are written in. Default `"javascript"`. `"typescript"` erases types without
   * checking them, and refuses the syntax that has runtime meaning (`enum`, parameter properties,
   * decorators) as a `SyntaxError`.
   */
  readonly language?: PsychoscriptLanguage;
  /**
   * The largest state a suspend may save, in bytes. A larger one refuses the suspend
   * (`CodeSuspendRefused`, nothing in flight) and the run goes on. Default: no ceiling — a state
   * is as large as everything the program holds.
   */
  readonly maxStateBytes?: number;
}

const ENFORCES: readonly CodeBudgetKey[] = ["timeMs", "outputBytes"];

export function psychoscriptCapabilities(config: PsychoscriptConfig = {}): CodeCapabilities {
  return {
    name: `psychoscript${config.language === "typescript" ? "+ts" : ""}`,
    enforces: ENFORCES,
    persistentContext: false,
    suspends: true,
  };
}
