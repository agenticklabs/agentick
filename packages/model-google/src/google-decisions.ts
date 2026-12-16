/**
 * `google.decisions()` — Gemini's Decisions API (`decisions.create`) as a
 * DecisionModelAdapter, on the Developer API at `v1beta` or on Vertex.
 */

import type {
  DecideInput,
  DecideResult,
  DecisionAnswer,
  DecisionModelAdapter,
  DecisionQuestion,
  DecisionQuestions,
  DecisionText,
  ExecuteErrorChannel,
  ExecutionTarget,
  MediaBlock,
  MediaSupport,
  NoulQuestion,
  RateCard,
  UsageStats,
} from "@agentick/spec";
import { ProviderRejected } from "@agentick/spec";
import { defineDecisionModelAdapter } from "@agentick/model";
import { GoogleGenAI, type Decisions, type GoogleGenAIRequestOptions } from "@google/genai";

import {
  DEVELOPER_API_VERSION,
  buildClientOptions,
  isVertexConfig,
  mapProviderError as mapGoogleError,
  type GoogleAdapterOptions,
} from "./google-adapter.js";

export const DEFAULT_DECISION_MODEL = "gemini-decision-2";

/** The Gemini Decision models' published context. */
export const DECISION_CONTEXT_WINDOW = 262_144;

/** The Decisions API takes inline bytes or a URI per item; `gs:` only once it reaches Vertex. */
export const DECISION_MEDIA: MediaSupport = {
  image: ["base64", "url"],
  document: ["base64", "url"],
  audio: ["base64", "url"],
  video: ["base64", "url"],
  urlSchemes: ["https"],
};

/** The one call the adapter makes — an injected client is the test seam. */
export interface GoogleDecisionClient {
  readonly decisions: {
    create(
      params: Decisions.CreateDecisionRequest & { api_version?: string },
      options?: GoogleGenAIRequestOptions,
    ): Promise<Decisions.CreateDecisionResponse>;
  };
}

export interface GoogleDecisionsOptions extends Omit<GoogleAdapterOptions, "client"> {
  readonly client?: GoogleDecisionClient;
  /** The framework ships no card; declare what you pay. */
  readonly rates?: RateCard;
}

export function googleDecisions(
  model: string = DEFAULT_DECISION_MODEL,
  options: GoogleDecisionsOptions = {},
): DecisionModelAdapter {
  const { client: injected, rates, ...adapterOptions } = options;
  let client = injected;
  const clientFor = (): GoogleDecisionClient =>
    (client ??= new GoogleGenAI(buildClientOptions(adapterOptions)));
  const onVertex = isVertexConfig(options.clientOptions);
  const apiVersion = onVertex ? undefined : DEVELOPER_API_VERSION;
  // Vertex refuses any prefixed name ("Unexpected model name format"); the Developer API takes `models/`.
  const bare = model.replace(/^models\//, "");
  const modelName = onVertex ? bare : `models/${bare}`;

  const target: ExecutionTarget = {
    kind: "decision-model",
    provider: "google",
    modelId: model,
    capabilities: { contextWindow: DECISION_CONTEXT_WINDOW, media: DECISION_MEDIA },
    ...(rates !== undefined ? { rates } : {}),
  };

  return defineDecisionModelAdapter({
    provider: "google",
    target,
    mapProviderError,
    async decide<Q extends DecisionQuestions>(input: DecideInput<Q>, signal?: AbortSignal) {
      const response = await clientFor().decisions.create(
        {
          model: modelName,
          input: toGoogleInput(input),
          questions: mapValues(input.questions, toGoogleQuestion),
          ...(apiVersion !== undefined ? { api_version: apiVersion } : {}),
        },
        signal !== undefined ? { signal } : undefined,
      );
      const blocked = response.prompt_feedback?.block_reason;
      if (blocked !== undefined) {
        const detail = response.prompt_feedback?.block_reason_message;
        throw new ProviderRejected({ message: `Input blocked: ${detail ?? blocked}` });
      }
      return {
        answers: mapValues(input.questions, (question, name) =>
          fromGoogleAnswer(question, response.answers?.[name], name),
        ) as DecideResult<Q>["answers"],
        ...(response.usage !== undefined ? { usage: usageFrom(response.usage) } : {}),
      };
    },
  });
}

function toGoogleInput(input: DecideInput): Decisions.CreateDecisionRequest["input"] {
  const state = typeof input.state === "string" ? input.state : JSON.stringify(input.state);
  if (input.media === undefined || input.media.length === 0) return state;
  return [{ type: "text", text: state }, ...input.media.map(toGoogleContent)];
}

function toGoogleContent(block: MediaBlock): Decisions.DecisionInputContent {
  const { source } = block;
  const mime_type = block.mimeType ?? source.mimeType;
  const where =
    source.type === "base64"
      ? { data: source.data }
      : source.type === "url"
        ? { uri: source.url }
        : undefined;
  // DECISION_MEDIA declares no `reference` source, so the executor refuses one before this.
  if (where === undefined)
    throw new ProviderRejected({ message: `Cannot send a ${source.type} source` });
  return { type: block.type, ...where, ...(mime_type !== undefined ? { mime_type } : {}) };
}

function mapValues<T, R>(
  record: { readonly [key: string]: T },
  map: (value: T, key: string) => R,
): Record<string, R> {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value, key)]));
}

function textOf(text: DecisionText | undefined): string | undefined {
  if (text === undefined || text === null) return undefined;
  return typeof text === "string" ? text : JSON.stringify(text);
}

/** Google requires instructions on every question; the family's are optional, so the name stands in. */
function toGoogleQuestion(question: DecisionQuestion, name: string): Decisions.Question {
  const instructions = textOf(question.instructions) ?? name;
  switch (question.type) {
    case "noul":
      return { type: "noul", instructions, ...noulCriteria(question) };
    case "choice":
      return {
        type: "choice",
        instructions,
        criteria: mapValues(question.criteria, (text) => textOf(text) ?? ""),
      };
    case "score":
      return {
        type: "score",
        instructions,
        criteria: question.criteria.map((level, index) => textOf(level) ?? String(index)),
      };
  }
}

function noulCriteria(question: NoulQuestion): { criteria?: Decisions.NoulCriteria } {
  const whenTrue = textOf(question.criteria?.true);
  const whenFalse = textOf(question.criteria?.false);
  if (whenTrue === undefined && whenFalse === undefined) return {};
  return {
    criteria: {
      ...(whenTrue !== undefined ? { true_description: whenTrue } : {}),
      ...(whenFalse !== undefined ? { false_description: whenFalse } : {}),
    },
  };
}

function fromGoogleAnswer(
  question: DecisionQuestion,
  answer: Decisions.Answer | undefined,
  name: string,
): DecisionAnswer {
  if (question.type === "noul" && answer?.type === "noul") {
    return { type: "noul", probability: answer.noul };
  }
  if (question.type === "choice" && answer?.type === "choice") {
    const { choice, confidence, probabilities } = answer;
    return { type: "choice", choice, confidence, probabilities };
  }
  if (question.type === "score" && answer?.type === "score") {
    const { score, confidence, probabilities } = answer;
    // The legend is the caller's own levels, so it keeps their type.
    return { type: "score", score, confidence, legend: { ...question.criteria }, probabilities };
  }
  throw new ProviderRejected({ message: `No ${question.type} answer for question "${name}"` });
}

function usageFrom(usage: NonNullable<Decisions.CreateDecisionResponse["usage"]>): UsageStats {
  const inputTokens = usage.total_input_tokens ?? 0;
  const outputTokens = usage.total_output_tokens ?? 0;
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

/** The decisions client throws the SDK's compat `APIError`: a numeric `status` and the parsed body. */
export function mapProviderError(cause: unknown): ExecuteErrorChannel {
  const status = (cause as { status?: unknown })?.status;
  if (cause instanceof Error && typeof status === "number") {
    const body = (cause as { error?: { error?: { message?: unknown } } }).error;
    const message = body?.error?.message;
    return new ProviderRejected({
      status,
      ...(typeof message === "string" ? { message } : {}),
      cause,
    });
  }
  return mapGoogleError(cause);
}
