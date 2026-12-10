/**
 * `@agentick/model-google` — Google (Gemini)
 * `LanguageModelAdapter` for Agentick v2.
 *
 * Ships `google(model?, options?)`, a factory producing the
 * provider-normalization part consumed by the ONE
 * `LanguageModelExecutor` in `@agentick/model-executor`. Supports both
 * the Gemini Developer API (apiKey) and Vertex AI
 * (project/location/auth) paths.
 */

import { google as languageModel } from "./google-adapter.js";
import { googleDecisions } from "./google-decisions.js";
import { googleEmbeddings, googleImages } from "./google-modalities.js";

export {
  type GoogleAdapterOptions,
  type CustomBlockDefinition,
  sanitizeSchemaForGemini,
} from "./google-adapter.js";

/**
 * The Google provider family: `google(model)` is the language-model
 * adapter; `google.images(model)` / `google.embeddings(model)` /
 * `google.decisions(model)` are the image-, embedding- and decision-model
 * adapters, sharing options + client resolution.
 */
export const google = Object.assign(languageModel, {
  images: googleImages,
  embeddings: googleEmbeddings,
  decisions: googleDecisions,
});

export {
  googleImages,
  googleEmbeddings,
  type GoogleImagesOptions,
  type GoogleEmbeddingsOptions,
  type GoogleModalityClient,
} from "./google-modalities.js";

export {
  googleDecisions,
  mapProviderError as mapDecisionProviderError,
  DEFAULT_DECISION_MODEL,
  DECISION_CONTEXT_WINDOW,
  type GoogleDecisionsOptions,
  type GoogleDecisionClient,
} from "./google-decisions.js";
