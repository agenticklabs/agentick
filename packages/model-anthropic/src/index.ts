/**
 * `@agentick/model-anthropic` — Anthropic `LanguageModelAdapter`
 * for Agentick v2 (ADR 52).
 *
 * Ships `anthropic(model?, options?)`, a factory producing the
 * provider-normalization part consumed by the ONE
 * `LanguageModelExecutor` in `@agentick/model-executor`, against the
 * Anthropic Messages API (`@anthropic-ai/sdk`), and
 * `anthropic.bedrock(model, options?)` / `anthropic.vertex(model, options?)`,
 * the same adapter against Claude on Amazon Bedrock and Google Vertex AI.
 *
 * @see docs/proposals/v2/blueprint/52-executors-and-model-adapters.md
 * @see docs/proposals/v2/anthropic-adapter-plan.md
 */

import { anthropic as languageModel } from "./anthropic-adapter.js";
import { anthropicBedrock } from "./bedrock.js";
import { anthropicVertex } from "./vertex.js";

export const anthropic = Object.assign(languageModel, {
  bedrock: anthropicBedrock,
  vertex: anthropicVertex,
});

export {
  type AnthropicAdapterOptions,
  type AnthropicTargetOptions,
  type CustomBlockDefinition,
} from "./anthropic-adapter.js";
export { anthropicBedrock, type AnthropicBedrockOptions } from "./bedrock.js";
export { anthropicVertex, type AnthropicVertexOptions } from "./vertex.js";
