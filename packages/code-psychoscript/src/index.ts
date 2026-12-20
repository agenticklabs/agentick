/**
 * `@agentick/code-psychoscript` — run model-authored code on psychoscript's confined bytecode VM.
 *
 * ```ts
 * import { withCode } from "@agentick/code";
 * import { psychoscriptRuntime } from "@agentick/code-psychoscript";
 *
 * const app = createApp(Agent, { extensions: [withCode({ runtime: psychoscriptRuntime() })] });
 * ```
 *
 * A program reaches nothing but its bindings, and a run in flight can be suspended to state and
 * resumed in another runtime: see the README on the language subset and on suspension.
 */

export { psychoscriptRuntime, type PsychoscriptProvider } from "./runtime.js";
export {
  psychoscriptCapabilities,
  type PsychoscriptConfig,
  type PsychoscriptLanguage,
} from "./capabilities.js";
