/**
 * `@agentick/model-anthropic` — Anthropic `LanguageModelAdapter`
 * for Agentick v2.
 *
 * Ships `anthropic(model?, options?)`, a factory producing the
 * provider-normalization part consumed by the ONE
 * `LanguageModelExecutor` in `@agentick/model-executor`, against the
 * Anthropic Messages API (`@anthropic-ai/sdk`).
 */

export {
  anthropic,
  type AnthropicAdapterOptions,
  type CustomBlockDefinition,
} from "./anthropic-adapter.js";
