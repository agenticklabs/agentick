/**
 * `anthropic.vertex(model, options?)` — Claude served by Google Vertex AI.
 *
 * The same Messages API through `@anthropic-ai/vertex-sdk`, authenticated by Google
 * application credentials. An optional peer, loaded on the first call.
 */

import type {
  AnthropicVertex,
  ClientOptions as VertexClientOptions,
} from "@anthropic-ai/vertex-sdk";
import type {
  Message as AnthropicMessage,
  RawMessageStreamEvent,
} from "@anthropic-ai/sdk/resources/messages";

import type { LanguageModelAdapter } from "@agentick/model";

import {
  anthropicOn,
  type AnthropicTargetOptions,
  type MessagesSurface,
} from "./anthropic-adapter.js";
import { loadPeer } from "./peer.js";

export interface AnthropicVertexOptions extends AnthropicTargetOptions {
  /**
   * `AnthropicVertex` constructor options: `region` (default `CLOUD_ML_REGION`; `global` for
   * the global endpoint), `projectId` (default `ANTHROPIC_VERTEX_PROJECT_ID`), `googleAuth`,
   * `accessToken`, `timeout`, `maxRetries`. Ignored when `client` is supplied.
   */
  readonly clientOptions?: VertexClientOptions;
  /** Inject a pre-built client (testing, shared clients). */
  readonly client?: Pick<AnthropicVertex, "messages" | "region">;
}

/** @param model A Vertex Claude model id, e.g. `claude-opus-4-1@20250805`. */
export function anthropicVertex(
  model: string,
  options: AnthropicVertexOptions = {},
): LanguageModelAdapter<AnthropicMessage, RawMessageStreamEvent> {
  const { clientOptions, client: injected, ...targetOptions } = options;
  let client: Pick<AnthropicVertex, "messages" | "region"> | undefined = injected;

  const surface: MessagesSurface = {
    client: async () =>
      (client ??= new (
        await loadPeer(
          "@anthropic-ai/vertex-sdk",
          "anthropic.vertex",
          () => import("@anthropic-ai/vertex-sdk"),
        )
      ).AnthropicVertex(clientOptions)),
    location: () => client?.region,
    // Neither `url` nor `gs://`: Claude on Vertex reads inline bytes only.
    media: { image: ["base64"], document: ["base64"] },
  };
  return anthropicOn(surface, model, targetOptions);
}
