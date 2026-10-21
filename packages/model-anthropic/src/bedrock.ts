/**
 * `anthropic.bedrock(model, options?)` — Claude served by Amazon Bedrock.
 *
 * The same Messages API through `@anthropic-ai/bedrock-sdk`, which signs each request
 * with the AWS credential chain. An optional peer: only adopters on Bedrock install it,
 * and it loads on the first call.
 */

import type {
  AnthropicBedrock,
  ClientOptions as BedrockClientOptions,
} from "@anthropic-ai/bedrock-sdk";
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

export interface AnthropicBedrockOptions extends AnthropicTargetOptions {
  /**
   * `AnthropicBedrock` constructor options: `awsRegion` (default `AWS_REGION`, then
   * `us-east-1`), static keys, `providerChainResolver`, `baseURL`, `timeout`, `maxRetries`.
   * Ignored when `client` is supplied.
   */
  readonly clientOptions?: BedrockClientOptions;
  /** Inject a pre-built client (testing, shared clients). */
  readonly client?: Pick<AnthropicBedrock, "messages" | "awsRegion">;
}

/**
 * @param model A Bedrock model or inference-profile id, e.g.
 *   `us.anthropic.claude-sonnet-4-5-20250929-v1:0` — not Anthropic's own model name.
 */
export function anthropicBedrock(
  model: string,
  options: AnthropicBedrockOptions = {},
): LanguageModelAdapter<AnthropicMessage, RawMessageStreamEvent> {
  const { clientOptions, client: injected, ...targetOptions } = options;
  let client: Pick<AnthropicBedrock, "messages" | "awsRegion"> | undefined = injected;

  const surface: MessagesSurface = {
    client: async () =>
      (client ??= new (
        await loadPeer(
          "@anthropic-ai/bedrock-sdk",
          "anthropic.bedrock",
          () => import("@anthropic-ai/bedrock-sdk"),
        )
      ).AnthropicBedrock(unchecked(clientOptions))),
    location: () => client?.awsRegion,
    // No `url`: Bedrock does not fetch on the model's behalf, so a URL source is declined with
    // a reason here instead of rejected by the provider.
    media: { image: ["base64"], document: ["base64"] },
  };
  return anthropicOn(surface, model, targetOptions);
}

/** The SDK's overloads reject an options value whose static-key shape is only known at runtime; it validates the keys itself. */
const unchecked = (options: BedrockClientOptions | undefined) =>
  options as BedrockClientOptions & {
    awsAccessKey?: null;
    awsSecretKey?: null;
    awsSessionToken?: null;
  };
