/**
 * `typesafe.decisions()` — TypeSafe.ai's System One as a DecisionModelAdapter.
 * The wire is `POST /v1/systemone`: a state, a map of typed
 * questions, and typed answers back. The mapping is near-identity; what the
 * adapter adds is the SDK client, the error map, and the target record.
 */

import type {
  DecideInput,
  DecideResult,
  DecisionModelAdapter,
  DecisionQuestions,
  ExecuteErrorChannel,
  ExecutionTarget,
  RateCard,
  UsageStats,
} from "@agentick/spec";
import { ProviderAborted, ProviderRejected, ProviderTimeout } from "@agentick/spec";
import { defaultMapProviderError, defineDecisionModelAdapter } from "@agentick/model";
import {
  APIError,
  APITimeoutError,
  APIUserAbortError,
  TypeSafeClient,
  type Questions,
  type RequestOptions,
  type SystemOneRequest,
  type SystemOneResult,
  type TypeSafeClientConfig,
} from "@typesafe-ai/sdk";

export const DEFAULT_DECISION_MODEL = "jev-latest";

/** The one call the adapter makes — an injected client is the test seam. */
export interface TypeSafeDecisionClient {
  systemOne<Q extends Questions>(
    request: SystemOneRequest<Q>,
    options?: RequestOptions,
  ): PromiseLike<SystemOneResult<Q>>;
}

export interface TypeSafeDecisionsOptions {
  /** Else `TYPESAFE_API_KEY`. */
  readonly apiKey?: string;
  readonly baseURL?: string;
  /** The SDK's whole config — retry policy, timeout, logger, fetch. `apiKey` / `baseURL` above win. */
  readonly clientOptions?: TypeSafeClientConfig;
  readonly client?: TypeSafeDecisionClient;
  /** The framework ships no card; declare what you pay. */
  readonly rates?: RateCard;
}

/** System One's published context: 64k tokens in total. */
export const CONTEXT_WINDOW = 64_000;

export function typesafeDecisions(
  model: string = DEFAULT_DECISION_MODEL,
  options: TypeSafeDecisionsOptions = {},
): DecisionModelAdapter {
  let client: TypeSafeDecisionClient | undefined = options.client;
  const clientFor = (): TypeSafeDecisionClient => {
    client ??= new TypeSafeClient({
      ...options.clientOptions,
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options.baseURL !== undefined ? { baseURL: options.baseURL } : {}),
    });
    return client;
  };

  const target: ExecutionTarget = {
    kind: "decision-model",
    provider: "typesafe",
    modelId: model,
    // Text-only: declaring no media makes the executor refuse a call that carries any.
    capabilities: { contextWindow: CONTEXT_WINDOW, media: {} },
    ...(options.rates !== undefined ? { rates: options.rates } : {}),
  };

  return defineDecisionModelAdapter({
    provider: "typesafe",
    target,
    mapProviderError,
    async decide<Q extends DecisionQuestions>(input: DecideInput<Q>, signal?: AbortSignal) {
      const result = await clientFor().systemOne(
        {
          model,
          state: input.state as SystemOneRequest["state"],
          questions: input.questions as unknown as Questions,
        },
        signal !== undefined ? { signal } : undefined,
      );
      return {
        answers: answersFrom(result.answers) as DecideResult<Q>["answers"],
        usage: usageFrom(result.usage),
        model: result.model,
      };
    },
  });
}

/** The wire names a yes/no answer `noul`; the family names it what it is. */
function answersFrom(answers: SystemOneResult<Questions>["answers"]): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(answers).map(([name, answer]) => [
      name,
      answer.type === "noul" ? { type: "noul", probability: answer.noul } : answer,
    ]),
  );
}

function usageFrom(usage: SystemOneResult<Questions>["usage"]): UsageStats {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    totalTokens: usage.input_tokens + usage.output_tokens,
  };
}

export function mapProviderError(cause: unknown): ExecuteErrorChannel {
  if (cause instanceof APIUserAbortError) return new ProviderAborted({ reason: cause.message });
  if (cause instanceof APITimeoutError) return new ProviderTimeout({ cause });
  if (cause instanceof APIError) {
    return new ProviderRejected({ status: cause.status, message: cause.message, cause });
  }
  return defaultMapProviderError(cause);
}
