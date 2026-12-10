/**
 * `google(model?, options?)` — the Gemini `LanguageModelAdapter`,
 * backed by the `@google/genai` SDK. Supports the Gemini
 * Developer API (apiKey path) and Vertex AI (project/location/auth
 * path).
 *
 * A plain Promise/AsyncIterable-shaped object consumed by
 * `LanguageModelExecutor` — zero Effect, zero substrate. Gemini
 * dialect handled at this layer:
 * - `sanitizeSchemaForGemini` — strict JSON-Schema subset for tool input
 * - `thoughtSignature` round-trip (Gemini 3+ thinking; opaque signature
 *   that MUST be sent back on subsequent turns to avoid
 *   MISSING_THOUGHT_SIGNATURE)
 * - `part.thought` flag routes text parts to the reasoning channel
 *   (Gemini 2.5+ thinking models)
 * - `thoughtsTokenCount` + `cachedContentTokenCount` usage surfacing
 * - Synthesized block boundaries (Gemini chunks carry none) — see
 *   `mapChunk`
 */

import {
  GoogleGenAI,
  FinishReason,
  type Content,
  type FunctionResponsePart,
  type GenerateContentConfig,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type GenerateContentResponseUsageMetadata,
  type GoogleGenAIOptions,
  type GroundingMetadata,
  type Part,
  type Tool as GoogleTool,
  type FunctionDeclaration,
} from "@google/genai";

import { generateId } from "@agentick/utils";
import type {
  Citation,
  ContentBlock,
  ExecuteInput,
  ExecutionTarget,
  LanguageModelExecutionResult,
  LanguageModelInput,
  LanguageModelMessage,
  LanguageModelMessageRole,
  LanguageModelMessagePart,
  LanguageModelStopReason,
  LanguageModelTool,
  MediaSource,
  NormalizeInput,
  ProviderOptions,
  RateCard,
  ServiceTier,
  Source,
  TextBlock,
  ToolCall,
  UsageStats,
} from "@agentick/spec";
import { mergeProviderOptions, SPEC_VERSION } from "@agentick/spec";

import {
  createSourceInterner,
  type CustomBlockDefinition,
  defaultFinalizeStream,
  defaultMapProviderError,
  defineLanguageModelAdapter,
  type DeltaTransform,
  lowerSemanticRole,
  type LanguageModelAdapter,
  resolveModelInfo,
  type SourceInterner,
  type StreamAccumulatorView,
  StreamTagParser,
  type StreamTagHandler,
  thinkTagTransform,
} from "@agentick/model";
import type { AdapterDelta } from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";
import { MalformedModelOutput, ProviderRejected, type ExecuteErrorChannel } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

// ============================================================================
// ProviderOptions augmentation — typed Google escape hatch (G5)
// ============================================================================

/**
 * All three v2 provider-option tiers contributed at once via the
 * SDK's actual types — no hand-rolled subsets.
 *
 * - `ProviderClientOptions["google"]`: {@link GoogleGenAIOptions} —
 *   every field the SDK constructor accepts (apiKey, vertexai,
 *   project, location, googleAuthOptions, httpOptions…).
 *
 * - `ProviderOptions["google"]`: {@link GenerateContentConfig} —
 *   every field the SDK accepts on per-call `config` (temperature,
 *   topP, topK, seed, safetySettings, thinkingConfig, cachedContent,
 *   responseLogprobs, …). Spread last onto the request config so
 *   any canonical knob the executor sets from
 *   `LanguageModelParameters` can be overridden by the adopter.
 *   Fields the executor controls structurally and SHOULD NOT be set
 *   via providerOptions: `systemInstruction`, `tools`, `abortSignal`,
 *   `httpOptions`.
 *
 * - `ProviderToolOptions["google"]`: `Partial<FunctionDeclaration>` —
 *   per-tool overrides merged onto the projected function
 *   declaration (e.g. `behavior`, custom `parameters`, etc.).
 */
declare module "@agentick/spec" {
  interface ProviderClientOptions {
    readonly google?: GoogleGenAIOptions;
  }
  interface ProviderOptions {
    readonly google?: GenerateContentConfig;
  }
  interface ProviderToolOptions {
    readonly google?: Partial<FunctionDeclaration>;
  }
  interface ProviderUsageMetadata {
    readonly google?: GenerateContentResponseUsageMetadata;
  }
}

// ============================================================================
// Construction options
// ============================================================================

export interface GoogleAdapterOptions {
  /**
   * SDK client construction options — every field
   * `@google/genai`'s `GoogleGenAI` constructor accepts (apiKey,
   * vertexai, project, location, googleAuthOptions, httpOptions, …).
   * Typed via the augmentable
   * {@link import("@agentick/spec").ProviderClientOptions} slot —
   * adopters get full IntelliSense from the SDK directly. Ignored
   * when `client` is supplied.
   *
   * Env-var fallbacks (`GOOGLE_API_KEY`, `GEMINI_API_KEY`,
   * `GOOGLE_GENAI_BASE_URL`) are applied during construction when the
   * corresponding field is absent.
   */
  readonly clientOptions?: GoogleGenAIOptions;
  /** Inject a pre-built `GoogleGenAI` client (testing, advanced setups). */
  readonly client?: GoogleGenAI;
  /** Whether `run()` streams by default. Per-call wins via the target. */
  readonly stream?: boolean;
  /**
   * Parse inline `<think>...</think>` tags in text. For Gemini 2.5+
   * thinking models, native `part.thought === true` is preferred —
   * this is for the niche case of piping a non-thinking Gemini
   * through a pre-prompt eliciting `<think>` artifacts.
   */
  readonly parseThinkTags?: boolean;
  /** Adopter-declared XML-like tags to extract (G12). */
  readonly customBlocks?: Readonly<Record<string, CustomBlockDefinition>>;
  /** Override the self-described target. */
  readonly target?: ExecutionTarget;
  /**
   * Adopter-supplied rates for this model. Lands on
   * {@link ExecutionTarget.rates}, so it rides the per-tick `<Model>`
   * cascade with no extra plumbing. Applied over an explicit `target`
   * too — declaring one must not silently drop the rates.
   *
   * The framework ships NO prices: without a card the tick is UNPRICED,
   * which rolls up as explicitly unpriced rather than as zero.
   */
  readonly rates?: RateCard;
  /**
   * Provider knobs applied to EVERY call this adapter makes. Lands on
   * {@link ExecutionTarget.providerOptions}, so it rides the per-tick
   * `<Model>` cascade with no extra plumbing, and folds OVER an explicit
   * `target`'s own bag — declaring one must not silently drop the knobs.
   *
   * The bag is OPAQUE: never validated or interpreted, spread last onto
   * the request. Folded by the canonical `mergeProviderOptions`
   * (per-namespace, one level deep, patch wins), so precedence reads
   * `<Model providerOptions>` (tree) > this > `target.providerOptions`.
   *
   * @example
   * ```ts
   * google("gemini-2.5-pro", {
   *   providerOptions: { google: { thinkingConfig: { thinkingBudget: 8192 } } },
   * });
   * ```
   */
  readonly providerOptions?: ProviderOptions;
}

export type { CustomBlockDefinition } from "@agentick/model";

// ============================================================================
// Internals
// ============================================================================

const SPEC_VERSION_LITERAL = SPEC_VERSION;
const DEFAULT_MODEL = "gemini-2.5-flash";

// ============================================================================
// google() — the adapter factory
// ============================================================================

/**
 * Provider-private state for Google's streaming pipeline. Google's
 * `GenerateContentResponse` chunks don't carry explicit block
 * boundaries — we infer them by watching the type (text vs thought vs
 * functionCall) of each `part`. The active block + counter live here.
 */
interface GoogleStreamState {
  blockIndex: number;
  activeKind: "text" | "reasoning" | null;
  finishReasonRaw: string | null;
  /** Google's `finishMessage` — the provider's own explanation, when given. */
  finishMessageRaw: string | null;
  /** Per-tool-call thoughtSignature carry (Gemini 2.5+). */
  thoughtSignatureByCallId: Map<string, string>;
}

function getGoogleState(accum: StreamAccumulatorView): GoogleStreamState {
  let s = accum.providerExtra as GoogleStreamState | undefined;
  if (!s) {
    s = {
      blockIndex: -1,
      activeKind: null,
      finishReasonRaw: null,
      finishMessageRaw: null,
      thoughtSignatureByCallId: new Map(),
    };
    accum.providerExtra = s;
  }
  return s;
}

/**
 * Construct the Gemini `LanguageModelAdapter`. Pass it wherever an
 * adapter is accepted — the app's `model:` slot (wrapped in the ONE
 * `LanguageModelExecutor`), `generate({ model: google("gemini-2.5-pro"),
 * ... })`, or a hand-constructed executor.
 *
 * The SDK client is constructed lazily on first use, so declaring the
 * adapter does not require `GOOGLE_API_KEY` / `GEMINI_API_KEY` until a
 * call actually happens (inject `options.client` to bypass).
 */
export function google(
  model?: string,
  options: GoogleAdapterOptions = {},
): LanguageModelAdapter<GenerateContentResponse, GenerateContentResponse> {
  const defaultModel = model;
  const parseThinkTags = options.parseThinkTags ?? false;
  const customBlocks = options.customBlocks;
  const catalog = resolveModelInfo({ provider: "google", modelId: model ?? DEFAULT_MODEL });
  /**
   * `gs://` is a VERTEX capability, not a Google one — the two endpoints behind
   * this adapter differ, and declaring the union was wrong for whichever was
   * configured. The Gemini / Agent Platform endpoint refuses a bucket URI
   * outright:
   *
   *   Referencing Google Cloud Storage files directly is not supported.
   *   Register them using FileService.RegisterFile first.
   *
   * Declared honestly, the framework DECLINES such a part with a stated reason
   * (`applyMediaSupport`) instead of letting the provider reject the whole
   * request — and an adopter reads a decline as "resolve this to something else
   * first", which is exactly the fix (`files.registerFiles` takes the bucket URI
   * itself and hands back a handle).
   *
   * Read off the same reconciliation the client is built from, so the
   * declaration cannot drift from the endpoint actually called.
   */
  const onVertex = isVertexConfig(options.clientOptions);
  const endpointLocation = onVertex ? buildClientOptions(options).location : undefined;
  const located = (usage: UsageStats): UsageStats =>
    endpointLocation === undefined ? usage : { ...usage, location: endpointLocation };
  const urlSchemes: readonly string[] = onVertex
    ? ["https", "http", "data", "gs"]
    : ["https", "http", "data"];
  const baseTarget: ExecutionTarget = options.target ?? {
    kind: "language-model",
    provider: "google",
    modelId: model ?? DEFAULT_MODEL,
    capabilities: {
      supportsTools: true,
      supportsStreaming: true,
      supportsJsonSchema: true,
      supportsVision: true,
      // Every modality goes through the ONE `googlePartFromSource` path, so all
      // four carry the same three kinds: `base64` → `inlineData`, `url` and `gcs`
      // → `fileData` with a `fileUri`. `reference` is an adopter-namespace id
      // Gemini's `fileUri` cannot accept and `s3` has no native form — declared
      // out here so the framework drops them with a stated reason instead of the
      // adapter dropping them quietly.
      media: {
        image: ["base64", "url"],
        document: ["base64", "url"],
        audio: ["base64", "url"],
        video: ["base64", "url"],
        // `gs:` ONLY on Vertex — see `onVertex` above.
        urlSchemes,
      },
      // Implicit caching on 2.5 and later, with no published lifetime: the
      // record says "caches" and nothing more, and the caller assumes the rest.
      cache: {},
      // The catalog knows the per-model numbers; these are the floor for a
      // model it has no row for. A wrong `maxOutputTokens` is not cosmetic —
      // it is what the compaction threshold and every headroom calculation
      // read, and 8k against a 64k model reserves eight times what it should.
      contextWindow: catalog?.contextWindow ?? 1_000_000,
      maxOutputTokens: catalog?.maxOutputTokens ?? 8_192,
    },
    // Gemini bills 258 tokens per 768² image tile (an image under 384² is one
    // flat tile), 32 tokens per second of audio and 263 per second of video; a
    // PDF page is rasterized to a tile plus its extracted text. A MediaSource
    // carries no dimensions or duration, so each of these is that formula at
    // one typical instance — a ~1024² screenshot, one page, one minute.
    mediaTokens: {
      image: 1_032,
      document: 1_300,
      audio: 1_920,
      video: 15_780,
    },
  };
  // `rates` and `providerOptions` layer OVER the resolved target, explicit
  // or default. An adopter who overrides the target is describing
  // capabilities and ids, not waiving the price card or the provider knobs —
  // swallowing either there would make every tick silently unpriced /
  // un-configured. The bag folds through the canonical merge so an explicit
  // target's own namespaces survive under the factory's.
  const target: ExecutionTarget = {
    ...baseTarget,
    ...omitUndefined({
      rates: options.rates,
      providerOptions: mergeProviderOptions(baseTarget.providerOptions, options.providerOptions),
    }),
  };

  let clientMemo: GoogleGenAI | undefined = options.client;
  const client = (): GoogleGenAI => (clientMemo ??= new GoogleGenAI(buildClientOptions(options)));

  return defineLanguageModelAdapter<
    GenerateContentResponse,
    GenerateContentResponse,
    GenerateContentParameters
  >({
    provider: "google",
    target,
    streamByDefault: options.stream ?? false,
    ...(customBlocks !== undefined ? { customBlocks } : {}),

    prepareRequest(input: ExecuteInput<LanguageModelInput>): GenerateContentParameters {
      return toGoogleParams(input.targetInput, input.target, defaultModel);
    },

    mapProviderError,

    send(
      request: GenerateContentParameters,
      _signal: AbortSignal | undefined,
    ): Promise<GenerateContentResponse> {
      // Google SDK doesn't accept an abort signal on the call directly;
      // aborts surface as the stream iterator throwing. We rely on the
      // executor's in-flight tracking + the user-supplied AbortController.
      return client().models.generateContent(request);
    },

    openStream(
      request: GenerateContentParameters,
      _signal: AbortSignal | undefined,
    ): Promise<AsyncIterable<GenerateContentResponse>> {
      // SDK doesn't accept signal here; the iterator throws when the
      // bridged abort fires.
      return client().models.generateContentStream(request) as unknown as Promise<
        AsyncIterable<GenerateContentResponse>
      >;
    },

    /**
     * Map a Google chunk's parts to deltas. Gemini doesn't use explicit
     * block boundaries — we synthesize them: when the kind of content
     * (text vs reasoning vs functionCall) changes, we close the previous
     * block and open a new one. State (block index, active kind,
     * `thoughtSignature`) lives on `accum.providerExtra`.
     */
    mapChunk(
      chunk: GenerateContentResponse,
      accum: StreamAccumulatorView,
    ): readonly AdapterDelta[] {
      const state = getGoogleState(accum);
      const out: AdapterDelta[] = [];

      // Capture `modelVersion` via synthetic message-start (only first time).
      if (chunk.modelVersion && !accum.messageStarted) {
        out.push({ type: "message-start", role: "assistant", model: chunk.modelVersion });
      }

      const candidate = chunk.candidates?.[0];
      if (!candidate) return out;
      const parts = candidate.content?.parts ?? [];

      // closeActive only fires for mid-chunk block transitions (text →
      // reasoning, text → functionCall, etc.). For the end-of-stream
      // close, we let the base's `finalizeStream` handle it — at finalize
      // time the accumulator is fully consistent. The `content` /
      // `reasoning` summary deltas are NOT emitted here because
      // accumulator text isn't applied until AFTER mapChunk returns
      // (Stream.tap runs per-delta); finalize emits them correctly.
      const closeActive = (): void => {
        if (state.activeKind === "text") {
          out.push({ type: "content-end", blockIndex: state.blockIndex });
        } else if (state.activeKind === "reasoning") {
          out.push({ type: "reasoning-end", blockIndex: state.blockIndex });
        }
        state.activeKind = null;
      };

      for (const part of parts) {
        const isThought = (part as { thought?: boolean }).thought === true;

        // Text path
        if (typeof part.text === "string" && part.text.length > 0) {
          if (isThought) {
            if (state.activeKind !== "reasoning") {
              closeActive();
              state.blockIndex += 1;
              out.push({ type: "reasoning-start", blockIndex: state.blockIndex });
              state.activeKind = "reasoning";
            }
            out.push({ type: "reasoning-delta", blockIndex: state.blockIndex, delta: part.text });
          } else {
            if (state.activeKind !== "text") {
              closeActive();
              state.blockIndex += 1;
              out.push({ type: "content-start", blockIndex: state.blockIndex, blockType: "text" });
              state.activeKind = "text";
            }
            out.push({ type: "content-delta", blockIndex: state.blockIndex, delta: part.text });
          }
          continue;
        }

        // Function call path
        if (part.functionCall) {
          closeActive();
          const fc = part.functionCall;
          const callId = fc.id ?? `call_${generateId()}`;
          const name = fc.name ?? "";
          const args = (fc.args ?? {}) as Record<string, unknown>;
          const signature = (part as { thoughtSignature?: string }).thoughtSignature;
          if (signature !== undefined) state.thoughtSignatureByCallId.set(callId, signature);
          state.blockIndex += 1;
          out.push({
            type: "tool-call-start",
            callId,
            name,
            blockIndex: state.blockIndex,
          });
          const jsonDelta = JSON.stringify(args);
          if (jsonDelta !== "{}") {
            out.push({ type: "tool-call-delta", callId, delta: jsonDelta });
          }
          out.push({ type: "tool-call-end", callId });
          const toolDelta: AdapterDelta = {
            type: "tool-call",
            callId,
            name,
            input: args,
            ...(signature !== undefined
              ? ({ providerMetadata: { google: { thoughtSignature: signature } } } as Record<
                  string,
                  unknown
                >)
              : {}),
          } as AdapterDelta;
          out.push(toolDelta);
        }
      }

      if (candidate.finishReason) {
        state.finishReasonRaw = candidate.finishReason;
        const msg = (candidate as { finishMessage?: unknown }).finishMessage;
        if (typeof msg === "string" && msg !== "") state.finishMessageRaw = msg;
        // Don't close blocks or emit message-end here — `finalizeStream`
        // does both with consistent accumulator state. We just emit a
        // `usage` delta so the base's finalize message-end carries the
        // right token counts.
        const usage = located(toUsageStats(chunk.usageMetadata));
        out.push({ type: "usage", usage });
      }
      return out;
    },

    /**
     * Late stop-reason mapping: the executor's default finalize would
     * emit `message-end` with `"end"` because no in-stream delta
     * carried Google's `finishReason`. Map it onto the view, then run
     * the executor's default finalization.
     */
    finalizeStream(accum: StreamAccumulatorView): readonly AdapterDelta[] {
      const state = getGoogleState(accum);
      if (isMalformedToolCallReason(state.finishReasonRaw)) {
        throw malformedToolCall(
          state.finishReasonRaw!,
          state.finishMessageRaw,
          omitUndefined({
            streamed: true,
            toolCalls: accum.toolCalls.size > 0 ? [...accum.toolCalls.keys()] : undefined,
            signaturesCaptured:
              state.thoughtSignatureByCallId.size > 0
                ? state.thoughtSignatureByCallId.size
                : undefined,
            lastBlockKind: state.activeKind ?? undefined,
          }),
        );
      }
      if (state.finishReasonRaw && accum.stopReason === "end") {
        accum.stopReason = mapFinishReason(state.finishReasonRaw);
      }
      // Same correction as `normalize`: Gemini reports `STOP` on a chunk that
      // carried `functionCall` parts, and `"end"` would tell the loop the turn
      // was answered when it was not. See the note there.
      if (accum.toolCalls.size > 0 && accum.stopReason === "end") {
        accum.stopReason = "tool_use";
      }
      return defaultFinalizeStream(accum);
    },

    /**
     * Reconstruct a canonical `GenerateContentResponse` from accumulator
     * state. Reassembles `candidates[0].content.parts` by walking blocks
     * in index order; preserves `thoughtSignature` on tool-call parts.
     */
    reconstructRaw(
      accum: StreamAccumulatorView,
      modelSeen: string | undefined,
    ): GenerateContentResponse {
      const state = getGoogleState(accum);
      const parts: Array<{
        text?: string;
        thought?: boolean;
        functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
        thoughtSignature?: string;
      }> = [];

      const allIndices = new Set<number>([
        ...accum.textByBlock.keys(),
        ...accum.reasoningByBlock.keys(),
        ...Array.from(accum.toolCalls.values()).map((c) => c.blockIndex),
      ]);
      const sorted = [...allIndices].sort((a, b) => a - b);
      for (const idx of sorted) {
        const text = accum.textByBlock.get(idx);
        if (text !== undefined && text.length > 0) {
          parts.push({ text });
          continue;
        }
        const reasoning = accum.reasoningByBlock.get(idx);
        if (reasoning !== undefined && reasoning.length > 0) {
          parts.push({ text: reasoning, thought: true });
          continue;
        }
        const tc = [...accum.toolCalls.values()].find((c) => c.blockIndex === idx);
        if (tc) {
          let parsed: Record<string, unknown> = {};
          try {
            parsed = tc.argsBuffer
              ? (JSON.parse(tc.argsBuffer) as Record<string, unknown>)
              : ((tc.input as Record<string, unknown>) ?? {});
          } catch {
            parsed = (tc.input as Record<string, unknown>) ?? {};
          }
          const sig = state.thoughtSignatureByCallId.get(tc.callId);
          parts.push({
            functionCall: { id: tc.callId, name: tc.name, args: parsed },
            ...omitUndefined({ thoughtSignature: sig }),
          });
        }
      }

      return {
        candidates: [
          {
            content: { role: "model", parts },
            finishReason: state.finishReasonRaw ?? "STOP",
            // Replayed onto the synthetic candidate so the SHARED normalize
            // path lifts it to `stopMessage` — one construction site, not two
            // that drift.
            ...(state.finishMessageRaw !== null ? { finishMessage: state.finishMessageRaw } : {}),
          },
        ],
        modelVersion: modelSeen ?? defaultModel ?? target.modelId,
        usageMetadata: {
          // The provider's own record first, so what the counters do not
          // carry (`trafficType`, modality breakdowns) survives the round-trip.
          ...accum.usage.providerMetadata?.google,
          promptTokenCount: accum.usage.inputTokens,
          // Back-map to Gemini's wire shape, where `candidatesTokenCount`
          // EXCLUDES thoughts — take them back out or the round-trip
          // through normalize() double-counts thinking.
          candidatesTokenCount: accum.usage.outputTokens - (accum.usage.reasoningTokens ?? 0),
          totalTokenCount: accum.usage.totalTokens,
          ...omitUndefined({
            thoughtsTokenCount: accum.usage.reasoningTokens,
            cachedContentTokenCount: accum.usage.cachedInputTokens,
          }),
        },
      } as unknown as GenerateContentResponse;
    },

    adapterTransforms(): readonly DeltaTransform[] {
      return parseThinkTags ? [thinkTagTransform()] : [];
    },

    normalize(raw: GenerateContentResponse): LanguageModelExecutionResult {
      const result = normalizeImpl({ targetOutput: raw, target });
      return result.usage === undefined ? result : { ...result, usage: located(result.usage) };
    },

    /**
     * Non-streaming + tag routing: same pattern as OpenAI/Anthropic.
     * Streaming path's transforms didn't run, so extract tags from each
     * text part here.
     */
    postProcessForNormalize(raw: GenerateContentResponse): GenerateContentResponse {
      if (!parseThinkTags && !customBlocks) return raw;
      const candidate = raw.candidates?.[0];
      const parts = candidate?.content?.parts;
      if (!parts) return raw;
      const newParts: typeof parts = [];
      let reasoningCarry = "";
      for (const part of parts) {
        if (typeof part.text === "string" && (part as { thought?: boolean }).thought !== true) {
          const cleaned = applyTagsToText(part.text, parseThinkTags, customBlocks);
          if (cleaned) {
            reasoningCarry += cleaned.reasoning;
            if (cleaned.text.length > 0) newParts.push({ ...part, text: cleaned.text });
          } else {
            newParts.push(part);
          }
        } else {
          newParts.push(part);
        }
      }
      if (reasoningCarry.length > 0) {
        newParts.unshift({ text: reasoningCarry, thought: true });
      }
      return {
        ...raw,
        candidates: [
          {
            ...candidate,
            content: { ...candidate?.content, parts: newParts },
          },
        ],
      } as GenerateContentResponse;
    },
  });
}

/**
 * Tag extraction for Google's non-streaming post-process. Same shape
 * as the OpenAI/Anthropic helpers.
 */
function applyTagsToText(
  text: string,
  parseThinkTags: boolean,
  customBlocks: Readonly<Record<string, CustomBlockDefinition>> | undefined,
): { text: string; reasoning: string } | null {
  const handlers: Record<string, StreamTagHandler> = {};
  const reasoningTags = new Set<string>();
  if (parseThinkTags) {
    handlers["think"] = {};
    reasoningTags.add("think");
  }
  if (customBlocks) {
    for (const [key, def] of Object.entries(customBlocks)) {
      const tagName = def.tag ?? key;
      const h: StreamTagHandler = {};
      if (def.onStart) h.onStart = def.onStart;
      if (def.onContent) h.onContent = def.onContent;
      if (def.onSelfClosing) h.onSelfClosing = def.onSelfClosing;
      handlers[tagName] = h;
    }
  }
  if (Object.keys(handlers).length === 0) return null;
  const parser = new StreamTagParser({ tags: handlers });
  const events = [...parser.process(text), ...parser.flush()];
  let cleanText = "";
  let reasoning = "";
  for (const ev of events) {
    if (ev.type === "text") cleanText += ev.content;
    else if (ev.type === "block" && reasoningTags.has(ev.tag)) reasoning += ev.content;
  }
  return { text: cleanText, reasoning };
}

// ============================================================================
// Provider errors
// ============================================================================

/** The parts of a Google error envelope worth reporting. */
interface GoogleErrorDetail {
  readonly message?: string;
  readonly status?: string;
  readonly code?: number;
}

/**
 * Peel Google's error envelope down to the sentence a human can act on.
 *
 * `GoogleGenAI` puts a SERIALIZED envelope in `Error.message`, and the envelope's own
 * `error.message` is frequently another serialized envelope. Reported raw, a
 * bad-request looked like this — one string, and the only useful eight words buried in
 * the middle of it:
 *
 *     {"error":{"message":"{\n  \"error\": {\n    \"code\": 400,\n    \"message\":
 *     \"Request contains an invalid argument.\",\n    \"status\":
 *     \"INVALID_ARGUMENT\"\n  }\n}\n","code":400,"status":"Bad Request"}}
 *
 * So the unwrap recurses: descend through `error`, and if the `message` it finds is
 * itself parseable JSON, descend again. The DEEPEST message wins, because the outer
 * layers are transport restatements ("Bad Request") while the inner one is the
 * provider's actual complaint.
 *
 * Bounded rather than `while (true)`: a malformed or hostile payload must not be able
 * to spin here, and no real envelope nests beyond a couple of levels.
 */
function googleErrorDetail(cause: unknown): GoogleErrorDetail {
  const raw = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  let detail: GoogleErrorDetail = {};
  let text: string | undefined = raw;
  for (let depth = 0; depth < 4 && text !== undefined; depth += 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      break;
    }
    const node = (parsed as { error?: unknown })?.error ?? parsed;
    if (typeof node !== "object" || node === null) break;
    const { message, status, code } = node as GoogleErrorDetail;
    // Each level overwrites only what it actually carries, so an inner level that
    // names just `message` keeps the outer `code`.
    detail = {
      ...detail,
      ...(typeof message === "string" && message !== "" ? { message } : {}),
      ...(typeof status === "string" ? { status } : {}),
      ...(typeof code === "number" ? { code } : {}),
    };
    // Descend only when the message is itself an envelope.
    text = typeof message === "string" && message.trimStart().startsWith("{") ? message : undefined;
  }
  return detail;
}

/**
 * Google's structured errors → a typed executor error, per the adapter seam
 * `LanguageModelAdapter.mapProviderError` ("override when your provider surfaces
 * structured errors you can extract more detail from"). Google does, and this adapter
 * did not take the seam — so every rejection reached the caller, the turn boundary and
 * the UI as an escaped JSON envelope.
 *
 * The raw cause stays attached; only the reported MESSAGE is cleaned.
 */
export function mapProviderError(cause: unknown): ExecuteErrorChannel {
  const detail = googleErrorDetail(cause);
  if (detail.message === undefined && detail.code === undefined) {
    // Nothing structured to extract — let the executor's default classification stand
    // rather than dressing an unknown failure as a provider rejection.
    return defaultMapProviderError(cause);
  }
  // `INVALID_ARGUMENT` and friends name the failure CLASS in a way the sentence often
  // does not ("Request contains an invalid argument." says nothing about which one).
  const message =
    detail.status !== undefined && detail.message !== undefined
      ? `${detail.message} [${detail.status}]`
      : detail.message;
  return new ProviderRejected({
    ...omitUndefined({ status: detail.code, message }),
    cause,
  });
}

// ============================================================================
// Client construction
// ============================================================================

/**
 * Resolve adapter options + environment into the `GoogleGenAI` constructor's
 * options — the one place the two sources are reconciled.
 *
 * Exported because the reconciliation has a rule in it (see `vertex` below) that
 * is worth pinning directly rather than inferring from a client that throws.
 */
/**
 * Has the adopter chosen VERTEX?
 *
 * `project` / `location` select Vertex on their own — `vertexai: true` is not
 * required — so this cannot be recovered by reading `vertexai` back off the
 * built options, which is why it is a predicate over the SUPPLIED ones.
 *
 * Two things depend on the answer and must never disagree: the client (Vertex
 * and an API key are mutually exclusive, and the env fallback would poison an
 * explicit Vertex config) and the media declaration (only Vertex reads `gs://`).
 */
export const DEVELOPER_API_VERSION = "v1beta";

export function isVertexConfig(opts: GoogleGenAIOptions | undefined): boolean {
  return opts?.vertexai === true || opts?.project !== undefined || opts?.location !== undefined;
}

export function buildClientOptions(opts: GoogleAdapterOptions): GoogleGenAIOptions {
  // Adopter-supplied clientOptions wins; env-var fallbacks fill in any
  // missing fields. Spread last so explicit clientOptions overrides
  // env-derived values.
  const supplied = opts.clientOptions;
  /**
   * `GoogleGenAI` treats `project`/`location` and `apiKey` as MUTUALLY EXCLUSIVE
   * and throws in its constructor when given both. The env fallback below is
   * therefore not merely a default — on a Vertex configuration it is poison: an
   * adopter who passed `{ vertexai: true, project, location }` and happens to have
   * `GOOGLE_API_KEY` in the environment got both, and every execution died in
   * single-digit milliseconds with
   *
   *   Project/location and API key are mutually exclusive in the client initializer.
   *
   * A fallback must never be able to invalidate an explicit choice. The adopter
   * said Vertex; the framework's job is to not undo that.
   */
  const vertex = isVertexConfig(supplied);

  const base: GoogleGenAIOptions = {};
  const envApiKey = process.env["GOOGLE_API_KEY"] ?? process.env["GEMINI_API_KEY"];
  // An adopter who passes BOTH an explicit `apiKey` and Vertex fields still gets
  // the SDK's error, and should — that conflict is theirs, and inventing a
  // precedence between two explicit instructions would be worse than reporting it.
  if (envApiKey !== undefined && !vertex) base.apiKey = envApiKey;
  // genai 3 moved the Developer API default to v1, which serves no preview models and no decisions.
  if (!vertex && process.env["GOOGLE_GENAI_API_VERSION"] === undefined) {
    base.apiVersion = DEVELOPER_API_VERSION;
  }
  const envBaseUrl = process.env["GOOGLE_GENAI_BASE_URL"];
  if (envBaseUrl !== undefined) {
    base.httpOptions = { baseUrl: envBaseUrl };
  }
  if (opts.clientOptions !== undefined) {
    // Merge httpOptions deeply so env baseUrl + adopter timeout/headers
    // both land.
    const merged: GoogleGenAIOptions = { ...base, ...opts.clientOptions };
    if (base.httpOptions !== undefined && opts.clientOptions.httpOptions !== undefined) {
      merged.httpOptions = { ...base.httpOptions, ...opts.clientOptions.httpOptions };
    }
    return merged;
  }
  return base;
}

// ============================================================================
// IR → Google params
// ============================================================================

function toGoogleParams(
  input: LanguageModelInput,
  target: ExecutionTarget,
  defaultModel: string | undefined,
): GenerateContentParameters {
  const { systemInstruction, contents } = toGoogleContents(input.messages);
  const fnTools = input.tools && input.tools.length > 0 ? toGoogleTools(input.tools) : [];
  // Pass D request-half: append this adapter's own provider-EXECUTED tool
  // slice (`provider === "google"`) onto the native `tools` array. Google's
  // grounding tools are shaped as `{ [key]: config }` (e.g. `{ googleSearch:
  // {} }`, `{ codeExecution: {} }`) — NOT `{ type }` — and ride as their own
  // `Tool` entries ALONGSIDE the single function-declaration `Tool`. Map each
  // to `{ [pt.type]: pt.config ?? {} }` verbatim. Other providers' slices are
  // ignored (each adapter owns exactly its own key).
  const providerTools = buildGoogleProviderTools(input.providerTools);
  const tools = [...fnTools, ...providerTools];

  const config: Record<string, unknown> = {};
  const p = input.parameters;
  if (p?.temperature !== undefined) config.temperature = p.temperature;
  if (p?.maxOutputTokens !== undefined) config.maxOutputTokens = p.maxOutputTokens;
  if (p?.topP !== undefined) config.topP = p.topP;
  if (p?.stopSequences !== undefined) config.stopSequences = [...p.stopSequences];
  if (p?.responseFormat !== undefined) {
    if (p.responseFormat.type === "json" || p.responseFormat.type === "json_schema") {
      config.responseMimeType = "application/json";
    }
    if (p.responseFormat.type === "json_schema" && p.responseFormat.schema) {
      config.responseSchema = p.responseFormat.schema;
    }
  }
  // Silently drop frequencyPenalty / presencePenalty — Gemini has no native support.
  // Canonical toolChoice → Google `toolConfig.functionCallingConfig`:
  // "auto"→AUTO, "none"→NONE, "required"→ANY, `{tool}`→ANY constrained to that
  // single `allowedFunctionNames` entry. Values are the string-enum members
  // (FunctionCallingConfigMode). Provider overrides in `providerOptions.google`
  // still win (spread last, below). The plural allowedFunctionNames multi-tool
  // restriction stays in the escape hatch — the canonical form is single-tool.
  if (p?.toolChoice !== undefined) {
    const tc = p.toolChoice;
    const functionCallingConfig =
      tc === "auto"
        ? { mode: "AUTO" }
        : tc === "none"
          ? { mode: "NONE" }
          : tc === "required"
            ? { mode: "ANY" }
            : { mode: "ANY", allowedFunctionNames: [tc.tool] };
    config.toolConfig = { functionCallingConfig };
  }

  if (systemInstruction !== undefined) config.systemInstruction = systemInstruction;
  if (tools.length > 0) config.tools = tools;

  // Ask for the thoughts, not just the bill for them.
  //
  // Gemini thinks whether or not you request thought parts: `thoughtsTokenCount`
  // comes back either way. But with `includeThoughts` unset, NO part carries
  // `thought: true` — so the reasoning channel this adapter routes to (see the
  // `part.thought` branch in the chunk mapper) is never fed, and a client that
  // wants to show or collapse reasoning has nothing to show or collapse.
  //
  // Worse than absent: with thinking on and no thought/answer boundary marked,
  // thought-shaped text has been observed arriving in the ANSWER — a model
  // narrating its own steps, or reciting its function-binding scaffolding, as
  // though it were the reply. Requesting thoughts gives the boundary a name.
  //
  // Defaulted ON rather than left to each call site: whether reasoning is
  // DISPLAYED is a client decision, and a client cannot decide about something
  // it was never sent. Turning it off is one line in `providerOptions.google`,
  // and the escape hatch below wins.
  config.thinkingConfig = { includeThoughts: true };

  // G5 — adopter escape hatch. `input.providerOptions` (project-time
  // fold of tree over target, #176) wins over the target's own bag;
  // merged defensively so a direct `buildParams(input, target)` still
  // applies the escape hatch. Spread last onto config.
  const overrides = mergeProviderOptions(target.providerOptions, input.providerOptions)?.google;
  if (overrides && typeof overrides === "object") {
    Object.assign(config, overrides);
    // `thinkingConfig` merges rather than replaces. An adopter naming a
    // `thinkingLevel` (or a `thinkingBudget`) is configuring how much the model
    // thinks, not asking to stop being SENT the thoughts — and a bare assign
    // dropped `includeThoughts`, which silently closes the reasoning channel
    // and puts thought-shaped text back in the answer.
    const declared = (overrides as { thinkingConfig?: Record<string, unknown> }).thinkingConfig;
    if (declared && typeof declared === "object") {
      config.thinkingConfig = { includeThoughts: true, ...declared };
    }
  }

  const params: GenerateContentParameters = {
    model: target.modelId ?? defaultModel ?? DEFAULT_MODEL,
    contents,
    ...(Object.keys(config).length > 0 ? { config } : {}),
  };
  return params;
}

/**
 * Google role vocabulary. `system` is handled before this table is consulted
 * (it becomes `systemInstruction`, not a content role) and `tool` results
 * ride a `user` turn, which is Gemini's shape for function responses.
 */
const GOOGLE_ROLES = {
  system: "user",
  user: "user",
  assistant: "model",
  tool: "user",
  grounding: "user",
  event: "user",
} as const satisfies Record<LanguageModelMessageRole, "user" | "model">;

function toGoogleContents(messages: ReadonlyArray<LanguageModelMessage>): {
  systemInstruction: { parts: Array<{ text: string }> } | undefined;
  contents: Content[];
} {
  const systemParts: string[] = [];
  const out: Content[] = [];

  for (const message of messages) {
    if (message.role === "system") {
      // Canonical `CacheBoundary` (`message.cache` / per-part `cache`) is a
      // deliberate NO-OP for Gemini (#212). Unlike Anthropic's inline
      // `cache_control`, Gemini caching is either implicit (automatic
      // prefix caching on 2.5 models — no translation needed, same posture
      // as OpenAI) or explicit, which requires a pre-created `CachedContent`
      // RESOURCE NAME the canonical hint cannot synthesize. Adopters wiring
      // explicit caching pass that resource via the
      // `providerOptions.google.cachedContent` escape hatch (folded onto
      // `config` in `toGoogleParams`). The hint's text still projects here;
      // only the (untranslatable) hint metadata is dropped.
      const text = message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n\n");
      if (text) systemParts.push(text);
      continue;
    }

    // Gemini has two content roles and no instruction channel. `grounding`
    // and `event` both land as `user` — an explicit table rather than a
    // fallthrough, so a role added upstream fails here at COMPILE time
    // instead of silently arriving as a human turn.
    const role: "user" | "model" = lowerSemanticRole(message.role, GOOGLE_ROLES);
    const parts: Part[] = [];

    for (const part of message.content) {
      switch (part.type) {
        case "text":
          if (part.text.length > 0) parts.push({ text: part.text });
          break;
        case "image": {
          // ONE path for all four media kinds now. This used to call
          // `imagePartFromUrl(part.imageUrl, …)` — a second projection that took a
          // pre-flattened string — so a `reference` source arrived here as a bare
          // adopter file id and was emitted as a `fileUri` Vertex rejects. Five lines
          // below, `document` had always done it correctly.
          const partOut = googlePartFromSource(part.source, part.mediaType, "image/jpeg");
          if (partOut) parts.push(partOut);
          break;
        }
        case "document": {
          const partOut = googlePartFromSource(part.source, part.mediaType, "application/pdf");
          if (partOut) parts.push(partOut);
          break;
        }
        case "audio": {
          const partOut = googlePartFromSource(part.source, part.mediaType, "audio/mpeg");
          if (partOut) parts.push(partOut);
          break;
        }
        case "video": {
          const partOut = googlePartFromSource(part.source, part.mediaType, "video/mp4");
          if (partOut) parts.push(partOut);
          break;
        }
        // TODO(adr-57-followup: google reasoning input): Gemini carries
        // reasoning round-trip via `thoughtSignature` on the functionCall
        // part (below), not a replayed reasoning content part — a bare
        // reasoning part is dropped rather than flattened to a text bomb.
        case "tool_use": {
          // Round-trip: `thoughtSignature` rides the INPUT part's
          // `providerOptions.google` (ADR 57 §2 — projected from the
          // block's `providerMetadata` at `messagePartFromBlock`).
          const signature = (
            part.providerOptions as Record<string, Record<string, unknown>> | undefined
          )?.["google"]?.["thoughtSignature"];
          const functionCallPart: Part = {
            functionCall: {
              id: part.id,
              name: part.name,
              args: (part.input ?? {}) as Record<string, unknown>,
            },
          };
          if (typeof signature === "string") {
            (functionCallPart as { thoughtSignature?: string }).thoughtSignature = signature;
          }
          parts.push(functionCallPart);
          break;
        }
        case "tool_result": {
          const media = toolResultMedia(part.content);
          parts.push({
            functionResponse: {
              id: part.toolUseId,
              name: lookupToolName(out, part.toolUseId) ?? part.toolUseId,
              response: toolResultResponse(part),
              ...(media.length > 0 ? { parts: media } : {}),
            },
          });
          break;
        }
      }
    }
    if (parts.length === 0) continue;

    // Coalesce same-role consecutive entries (Google supports both
    // alternation and same-role coalescing, but coalescing is cleaner) —
    // EXCEPT after a functionResponse. Vertex rejects any non-functionResponse
    // part following a functionResponse within one content ("Requests ending
    // with a model turn are not supported", a misleading 400); the Developer
    // API accepts it. Splitting into a fresh same-role content is accepted by
    // both. Real shapes that hit this: retrieved-context/grounding rendered
    // after a tool result, and a user message sent after an execution died
    // between a tool result and its answer.
    for (const part of parts) {
      const last = out[out.length - 1];
      const lastPart = last?.parts?.[last.parts.length - 1];
      const mustSplit =
        lastPart !== undefined && "functionResponse" in lastPart && !("functionResponse" in part);
      if (last && last.role === role && !mustSplit) {
        (last.parts as Part[]).push(part);
      } else {
        out.push({ role, parts: [part] });
      }
    }
  }

  const systemInstruction =
    systemParts.length > 0 ? { parts: [{ text: systemParts.join("\n\n") }] } : undefined;

  return { systemInstruction, contents: out };
}

/**
 * Flatten a tool result's blocks to text. Empty when the tool returned nothing —
 * the CALLER decides what an absent result means, because that depends entirely on
 * whether the call succeeded.
 */
function toolResultText(parts: ReadonlyArray<LanguageModelMessagePart>): string {
  const out: string[] = [];
  for (const part of parts) {
    if (part.type === "text") out.push(part.text);
    else if (!isMediaPart(part)) out.push(JSON.stringify(part));
  }
  return out.join("\n");
}

const isMediaPart = (
  part: LanguageModelMessagePart,
): part is Extract<LanguageModelMessagePart, { type: "image" | "document" | "audio" | "video" }> =>
  part.type === "image" ||
  part.type === "document" ||
  part.type === "audio" ||
  part.type === "video";

/**
 * Media inside a tool result rides `functionResponse.parts`, Gemini's multimodal
 * function response — never stringified into the JSON payload, where it is
 * unreadable and, for base64, a third larger than the bytes it stands for.
 */
function toolResultMedia(parts: ReadonlyArray<LanguageModelMessagePart>): FunctionResponsePart[] {
  const out: FunctionResponsePart[] = [];
  for (const part of parts) {
    if (!isMediaPart(part)) continue;
    const projected = googlePartFromSource(part.source, part.mediaType, DEFAULT_MIME[part.type]);
    if (projected?.inlineData) out.push({ inlineData: projected.inlineData });
    else if (projected?.fileData) out.push({ fileData: projected.fileData });
  }
  return out;
}

const DEFAULT_MIME = {
  image: "image/jpeg",
  document: "application/pdf",
  audio: "audio/mpeg",
  video: "video/mp4",
} as const;

/**
 * The `functionResponse.response` payload for one tool result.
 *
 * **A failed call must not read as a successful one.** `isError` was dropped here
 * and an empty result was filled in with the literal `"Done"` — so a tool that threw
 * reached the model as `{ result: "Done" }`, which is not merely uninformative but
 * affirmatively false. Observed live: `resource_read` failed, Gemini was told
 * "Done", and it retried the same uri and then reported that the tool "is not
 * returning the expected content, only a 'Done' status" — the model diagnosing the
 * adapter, because the adapter had lied to it.
 *
 * `response` is a free-form Struct, so `error` is the idiomatic key for the failure
 * case and the model reads it as one.
 *
 * `"Done"` survives for a SUCCESSFUL call that returned nothing, where it is true: a
 * void tool (navigate, dismiss) did its work and has nothing to say. The defect was
 * never the word, it was using it for both outcomes.
 */
function toolResultResponse(part: {
  readonly content: ReadonlyArray<LanguageModelMessagePart>;
  readonly isError?: boolean;
}): Record<string, unknown> {
  const text = toolResultText(part.content);
  if (part.isError === true) {
    // A failure with no message still has to say it failed, or the model sees an
    // empty error and guesses.
    return { error: text.length > 0 ? text : "the tool call failed and reported no message" };
  }
  return { result: text.length > 0 ? text : "Done" };
}

/**
 * Look up the function name associated with a previously-emitted
 * functionCall in the contents-so-far. Gemini requires the
 * functionResponse's `name` to match the original call's name (not the
 * id). Returns undefined if not found.
 */
function lookupToolName(contents: ReadonlyArray<Content>, toolUseId: string): string | undefined {
  for (let i = contents.length - 1; i >= 0; i--) {
    const c = contents[i];
    if (!c || !Array.isArray(c.parts)) continue;
    for (const p of c.parts) {
      if (p.functionCall && p.functionCall.id === toolUseId) {
        return p.functionCall.name;
      }
    }
  }
  return undefined;
}

/**
 * Project a {@link MediaSource} to a Gemini `Part` — image, document, audio and video
 * alike. `base64` → `inlineData`; `url` → `fileData` with a `fileUri`, which is how a
 * `gs://` URI reaches Vertex natively (the `gcs` variant that used to sit here was
 * deleted: this arm already did the work, and the framework was only recomposing
 * `gs://${bucket}/${object}` for it). `reference` has no valid Gemini form and is
 * declined.
 *
 * The single path. Images used to have their own string-taking projection, which is how
 * a `reference` reached the wire as a bare file id.
 *
 * TODO(decline-reporting): `null` here is a VERDICT — this adapter has decided, locally
 * and with certainty, that this block cannot go on the wire. `detectDroppedInputs` now
 * makes that OBSERVABLE without any cooperation from this function, so the remaining gap
 * is narrower than it was: the verdict is not REPORTED. It reaches no stream, no hook and
 * no result, so an application only learns of a dropped attachment by auditing for it.
 * See "Repair is yours" in `@agentick/model`'s README.
 */
export function googlePartFromSource(
  source: MediaSource,
  mediaType: string | undefined,
  defaultMime: string,
): Part | null {
  switch (source.type) {
    case "base64":
      return {
        inlineData: { mimeType: source.mimeType ?? mediaType ?? defaultMime, data: source.data },
      };
    case "url":
      return {
        fileData: { mimeType: source.mimeType ?? mediaType ?? defaultMime, fileUri: source.url },
      };
    case "reference":
      // DECLINED, deliberately. `fileId` is in the ADOPTER's namespace (see
      // `FileReferenceSource`) and Gemini's `fileUri` accepts only a `gs://` URI or one
      // of its own Files API URIs — so there is no id this adapter could turn into a
      // valid one. It used to send the bare id and get, every time:
      //
      //   Unable to submit request because the fileUri parameter must be a Cloud
      //   Storage or HTTP(S) URI but the entered value was '019faa2c-5506-…'
      //
      // Emitting a request you KNOW the provider rejects is worse than emitting
      // nothing: the rejection is deterministic and the timeline entry is durable, so
      // every later turn resends it and fails identically — one attachment renders a
      // conversation permanently unusable. Dropping the block costs the model one
      // image; guessing cost the user their thread.
      //
      // An app that uses `reference` resolves it to `gcs` / `url` / `base64` before the
      // request leaves, via the `onModelGenerate` middleware. The `gcs` arm above then
      // projects it to `gs://…`, which Vertex reads natively with zero bytes moved.
      return null;
    default:
      // s3 has no native Gemini source — TODO(adr-57-followup: google s3
      // staged sources).
      return null;
  }
}

function toGoogleTools(tools: ReadonlyArray<LanguageModelTool>): GoogleTool[] {
  const functionDeclarations: FunctionDeclaration[] = tools.map((t) => {
    const base: FunctionDeclaration = {
      name: t.name,
      ...omitUndefined({ description: t.description }),
      parameters: ensureObjectSchema(
        sanitizeSchemaForGemini(t.inputSchema as Record<string, unknown>),
      ) as FunctionDeclaration["parameters"],
    };
    // Per-tool providerOptions.google — adopter-supplied overrides
    // win over executor-projected defaults.
    const overrides = t.providerOptions?.google;
    return overrides ? { ...base, ...overrides } : base;
  });
  return [{ functionDeclarations }];
}

/**
 * Pass D request-half: map the `provider === "google"` slice of
 * `input.providerTools` onto Gemini's native grounding-tool shape. Unlike
 * function tools (one `Tool` with `functionDeclarations`), Google grounding
 * tools are keyed objects — `{ googleSearch: {} }`, `{ codeExecution: {} }`,
 * `{ urlContext: {} }` — each a distinct `Tool` in `config.tools`. Map each
 * wire entry to `{ [pt.type]: pt.config ?? {} }` verbatim; passthrough, no
 * per-tool knowledge. Other providers' slices are ignored.
 */
function buildGoogleProviderTools(
  providerTools: LanguageModelInput["providerTools"],
): GoogleTool[] {
  if (!providerTools) return [];
  const out: GoogleTool[] = [];
  for (const pt of providerTools) {
    if (pt.provider !== "google") continue;
    out.push({ [pt.type]: pt.config ?? {} } as unknown as GoogleTool);
  }
  return out;
}

// ============================================================================
// GenerateContentResponse → LanguageModelExecutionResult
// ============================================================================

function normalizeImpl(input: NormalizeInput<unknown>): LanguageModelExecutionResult {
  const raw = input.targetOutput;
  if (!isGoogleResponse(raw)) {
    throw new Error("normalize expected Google GenerateContentResponse shape");
  }
  // Provenance-half (Pass D): googleSearch grounding is response METADATA, not a
  // discrete provider tool_result — `candidate.groundingMetadata` carries
  // `groundingSupports[]` anchoring spans of the assistant text to
  // `groundingChunks[].web` sources. It is mapped to `Citation[]` on the annotated
  // text block below (keyed by `segment.partIndex`). Because grounding is metadata
  // and NOT a `tool_result`, there is deliberately NO `executedBy` stamp for it —
  // this is the honest shape of Google grounding, not a gap. Function `tool_use`
  // (functionCall parts) are the only dispatchable calls; grounding emits none.
  //
  // TODO(pass-d): codeExecution provenance (`executableCode` /
  //   `codeExecutionResult` parts) IS a provider-run tool result that would carry
  //   `executedBy: "provider:google"`, but it is out of scope for this
  //   grounding-citation pass and un-mapped here. Narrowed, greppable.
  const candidate = raw.candidates?.[0];
  if (isMalformedToolCallReason(candidate?.finishReason)) {
    throw malformedToolCall(
      candidate!.finishReason!,
      (candidate as { finishMessage?: unknown }).finishMessage as string | undefined,
      candidateDetail(raw),
    );
  }
  const output: ContentBlock[] = [];
  const toolCalls: ToolCall[] = [];
  // part-index → output-block index, so grounding citations (which reference a
  // `segment.partIndex`) can be attached to the correct text block.
  const partIndexToOutputIndex = new Map<number, number>();

  if (candidate?.content?.parts) {
    const parts = candidate.content.parts;
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi];
      const isThought = (part as { thought?: boolean }).thought === true;
      if (typeof part.text === "string" && part.text.length > 0) {
        if (isThought) {
          output.push(blocks.reasoning(part.text));
        } else {
          partIndexToOutputIndex.set(pi, output.length);
          output.push(blocks.text(part.text));
        }
        continue;
      }
      if (part.functionCall) {
        const fc = part.functionCall;
        const id = fc.id ?? `call_${generateId()}`;
        const name = fc.name ?? "";
        const args = (fc.args ?? {}) as Record<string, unknown>;
        const signature = (part as { thoughtSignature?: string }).thoughtSignature;
        const providerMetadata =
          signature !== undefined ? { google: { thoughtSignature: signature } } : undefined;
        output.push(blocks.toolUse(id, name, args, { providerMetadata }));
        toolCalls.push({
          id,
          name,
          input: args,
          ...(providerMetadata !== undefined ? { providerMetadata } : {}),
        });
      }
    }
  }

  // One interner per normalize (per turn): a grounding chunk (web source) cited
  // by many supports / across many text blocks mints one `Source` with one
  // turn-stable id, so the message-level roll-up dedupes it.
  const interner = createSourceInterner();
  attachGroundingCitations(output, partIndexToOutputIndex, candidate?.groundingMetadata, interner);

  // Gemini has NO tool-use finish reason — a candidate carrying `functionCall`
  // parts still reports `STOP`. Normalizing that to `"end"` is a lie in the
  // canonical vocabulary: the model stopped in order to call tools, which is
  // exactly what `"tool_use"` means. Translating provider vocabulary is this
  // adapter's job, so the correction belongs here and not in every consumer.
  const stopReason =
    toolCalls.length > 0 && mapFinishReason(candidate?.finishReason) === "end"
      ? "tool_use"
      : mapFinishReason(candidate?.finishReason);
  const usage = toUsageStats(raw.usageMetadata);

  // The provider's own explanation, when it gives one.
  const finishMessage = (candidate as { finishMessage?: unknown } | undefined)?.finishMessage;
  const result: LanguageModelExecutionResult = {
    specVersion: SPEC_VERSION_LITERAL,
    output,
    stopReason,
    usage,
    ...(typeof finishMessage === "string" && finishMessage !== ""
      ? { stopMessage: finishMessage }
      : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    raw,
  };
  return result;
}

/**
 * Pass D provenance-half: map Google's `candidate.groundingMetadata` onto
 * canonical {@link Citation}s and attach them to the annotated text blocks.
 *
 * Each `groundingSupports[]` entry anchors a `segment` (a span of the assistant
 * text, byte offsets `startIndex`/`endIndex` within `segment.partIndex`) to one
 * or more `groundingChunkIndices` into `groundingChunks[]`. We emit one
 * {@link Citation} per (support × chunk) pair so each cited web source retains
 * its own `confidenceScores[i]` — the referenced {@link Source} (minted / deduped
 * via the turn-scoped `interner`) from `chunk.web{uri,title}`, `citedText` from
 * `segment.text`, `range` from the segment span. Citations are grouped by
 * `segment.partIndex` (defaulting to the first text block when the provider omits
 * it) and attached to the corresponding text block alongside that block's deduped
 * referenced {@link BaseContentBlock.sources}.
 *
 * Grounding is METADATA, not a `tool_result` — no `executedBy` stamp (see the
 * normalizeImpl note). Mutates `output` in place.
 */
function attachGroundingCitations(
  output: ContentBlock[],
  partIndexToOutputIndex: Map<number, number>,
  grounding: GroundingMetadata | undefined,
  interner: SourceInterner,
): void {
  if (!grounding) return;
  const supports = grounding.groundingSupports;
  if (!supports || supports.length === 0) return;
  const chunks = grounding.groundingChunks ?? [];

  const firstTextPartIndex =
    partIndexToOutputIndex.size > 0 ? [...partIndexToOutputIndex.keys()][0] : undefined;
  const byPartIndex = new Map<number, Citation[]>();
  // Per-block deduped Source set (keyed by turn-stable id), grouped by partIndex.
  const sourcesByPartIndex = new Map<number, Map<string, Source>>();

  for (const support of supports) {
    const segment = support.segment;
    const chunkIndices = support.groundingChunkIndices ?? [];
    const confidences = support.confidenceScores ?? [];
    const partIndex = segment?.partIndex ?? firstTextPartIndex ?? 0;
    const range =
      segment?.startIndex != null && segment.endIndex != null
        ? { start: segment.startIndex, end: segment.endIndex }
        : undefined;

    for (let i = 0; i < chunkIndices.length; i++) {
      const web = chunks[chunkIndices[i]]?.web;
      const source = interner.intern({
        ...(web?.uri ? { url: web.uri } : {}),
        ...(web?.title ? { title: web.title } : {}),
      });
      let blockSources = sourcesByPartIndex.get(partIndex);
      if (!blockSources) {
        blockSources = new Map<string, Source>();
        sourcesByPartIndex.set(partIndex, blockSources);
      }
      blockSources.set(source.id, source);
      const confidence = confidences[i];
      const citation: Citation = {
        sourceId: source.id,
        ...(segment?.text ? { citedText: segment.text } : {}),
        ...(range ? { range } : {}),
        ...(typeof confidence === "number" ? { confidence } : {}),
      };
      const bucket = byPartIndex.get(partIndex);
      if (bucket) bucket.push(citation);
      else byPartIndex.set(partIndex, [citation]);
    }
  }

  for (const [partIndex, citations] of byPartIndex) {
    const oi = partIndexToOutputIndex.get(partIndex);
    if (oi === undefined) continue;
    const sources = [...(sourcesByPartIndex.get(partIndex)?.values() ?? [])];
    output[oi] = { ...(output[oi] as TextBlock), citations, sources };
  }
}

function isGoogleResponse(v: unknown): v is GenerateContentResponse {
  if (!v || typeof v !== "object") return false;
  const o = v as { candidates?: unknown };
  return Array.isArray(o.candidates);
}

function toUsageStats(usage: GenerateContentResponse["usageMetadata"]): UsageStats {
  if (!usage) {
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  }
  // `promptTokenCount` already includes `cachedContentTokenCount`, so
  // input needs no folding.
  const inputTokens = usage.promptTokenCount ?? 0;
  // `candidatesTokenCount` EXCLUDES thoughts, but Gemini bills thinking at
  // the output rate and both other providers report reasoning INSIDE their
  // output counter. `reasoningTokens ⊆ outputTokens` is normative, so fold
  // thoughts in — otherwise Google under-reports billable output
  // (usage-cost.md §2, D6). `totalTokenCount` already counts them, which is
  // why the two disagreed before this fold.
  const thoughts = usage.thoughtsTokenCount ?? 0;
  const outputTokens = (usage.candidatesTokenCount ?? 0) + thoughts;
  const totalTokens = usage.totalTokenCount ?? inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(usage.thoughtsTokenCount != null ? { reasoningTokens: thoughts } : {}),
    ...(usage.cachedContentTokenCount != null
      ? { cachedInputTokens: usage.cachedContentTokenCount }
      : {}),
    ...omitUndefined({ serviceTier: serviceTierOf(usage.trafficType) }),
    providerMetadata: { google: usage },
  };
}

/** Vertex's `trafficType`; the Developer API reports none. */
function serviceTierOf(trafficType: string | undefined): ServiceTier | undefined {
  switch (trafficType) {
    case "ON_DEMAND":
      return "standard";
    case "ON_DEMAND_PRIORITY":
      return "priority";
    case "ON_DEMAND_FLEX":
      return "flex";
    case "PROVISIONED_THROUGHPUT":
      return "provisioned";
    default:
      return undefined;
  }
}

// ============================================================================
// Stop-reason mapping
// ============================================================================

/**
 * Map Google's full FinishReason enum (incl. SAFETY, RECITATION,
 * MALFORMED_FUNCTION_CALL, MISSING_THOUGHT_SIGNATURE, IMAGE_* etc.)
 * to the normalized `LanguageModelStopReason`. Mirrors v1's table.
 */
function mapFinishReason(
  reason: FinishReason | string | null | undefined,
): LanguageModelStopReason {
  if (!reason) return "end";
  switch (reason) {
    case FinishReason.STOP:
    case "STOP":
      return "end";
    case FinishReason.MAX_TOKENS:
    case "MAX_TOKENS":
      return "max_tokens";
    case FinishReason.SAFETY:
    case "SAFETY":
    case FinishReason.RECITATION:
    case "RECITATION":
    case FinishReason.BLOCKLIST:
    case "BLOCKLIST":
    case FinishReason.PROHIBITED_CONTENT:
    case "PROHIBITED_CONTENT":
    case FinishReason.SPII:
    case "SPII":
    case FinishReason.IMAGE_SAFETY:
    case "IMAGE_SAFETY":
    case FinishReason.IMAGE_PROHIBITED_CONTENT:
    case "IMAGE_PROHIBITED_CONTENT":
    case FinishReason.IMAGE_RECITATION:
    case "IMAGE_RECITATION":
    case FinishReason.LANGUAGE:
    case "LANGUAGE":
      return "content_filter";
    default:
      return "other";
  }
}

/**
 * The four finish reasons that mean *the model tried to call a tool and Google
 * rejected the attempt*. Not a stop reason: these never reach
 * {@link mapFinishReason}, because both entry points raise
 * {@link MalformedModelOutput} first.
 */
function isMalformedToolCallReason(reason: FinishReason | string | null | undefined): boolean {
  return (
    reason === FinishReason.MALFORMED_FUNCTION_CALL ||
    reason === "MALFORMED_FUNCTION_CALL" ||
    reason === "UNEXPECTED_TOOL_CALL" ||
    reason === "TOO_MANY_TOOL_CALLS" ||
    reason === "MISSING_THOUGHT_SIGNATURE"
  );
}

/**
 * Gemini's `finishMessage` for a malformed function call contains the OFFENDING
 * TEXT the model emitted — when Google supplies it, which it often does not.
 * `detail` carries what the throw site could see instead (candidate part
 * inventory, accumulated tool calls, signature counts), so a bare
 * "MALFORMED_FUNCTION_CALL" in a client stops being the entire evidence.
 * Everything rides `cause`, so the family's `causeMessage` fold puts it on the
 * error's `message` (clamped at 2KB by `clampErrorDetail`).
 */
function malformedToolCall(
  reason: FinishReason | string,
  finishMessage: string | null | undefined,
  detail?: Record<string, unknown>,
): MalformedModelOutput {
  const parts = [String(reason)];
  if (finishMessage) parts.push(finishMessage);
  if (detail && Object.keys(detail).length > 0) parts.push(JSON.stringify(detail));
  return new MalformedModelOutput({ cause: new Error(parts.join(" | ")) });
}

/** Compact inventory of a response candidate — the malformed-call evidence. */
function candidateDetail(raw: GenerateContentResponse): Record<string, unknown> {
  const candidate = raw.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  const kinds: string[] = [];
  let textSnippet = "";
  for (const part of parts) {
    if (typeof part.text === "string") {
      kinds.push((part as { thought?: boolean }).thought === true ? "thought" : "text");
      if (textSnippet.length < 500) textSnippet += part.text;
    } else if (part.functionCall) {
      const sig = (part as { thoughtSignature?: string }).thoughtSignature;
      kinds.push(`functionCall:${part.functionCall.name ?? "?"}${sig ? "" : ":no-sig"}`);
    } else {
      kinds.push(Object.keys(part)[0] ?? "unknown");
    }
  }
  return omitUndefined({
    parts: kinds.length > 0 ? kinds : undefined,
    text: textSnippet ? textSnippet.slice(0, 500) : undefined,
    blockReason: raw.promptFeedback?.blockReason,
    model: (raw as { modelVersion?: string }).modelVersion,
  });
}

// ============================================================================
// Schema sanitization — Gemini supports a strict JSON Schema subset.
// ============================================================================

/**
 * Sanitize a JSON Schema for Gemini's function-declaration format.
 * Recursively strips unsupported features while preserving intent.
 *
 * Removed: $ref, $defs/$definitions, additionalItems, propertyNames.
 * additionalProperties: {} dropped, false retained, {schema} dropped.
 * items: [array] (tuple) collapsed to first item's schema.
 * anyOf/oneOf with $ref entries: filtered out; single → inlined; all
 * $ref → object fallback.
 */
export function sanitizeSchemaForGemini(schema: unknown, depth = 0): unknown {
  if (!schema || typeof schema !== "object" || depth > 15) return schema;
  if (Array.isArray(schema)) {
    return schema.map((item) => sanitizeSchemaForGemini(item, depth + 1));
  }
  const obj = schema as Record<string, unknown>;
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(obj)) {
    if (
      key === "$ref" ||
      key === "$defs" ||
      key === "$definitions" ||
      key === "additionalItems" ||
      key === "propertyNames"
    ) {
      continue;
    }

    if (key === "additionalProperties") {
      if (value && typeof value === "object" && Object.keys(value).length === 0) {
        continue;
      }
      if (value === false) {
        result[key] = value;
        continue;
      }
      continue;
    }

    if (key === "items" && Array.isArray(value)) {
      const first = value[0];
      result[key] = first ? sanitizeSchemaForGemini(first, depth + 1) : { type: "string" };
      continue;
    }

    if ((key === "anyOf" || key === "oneOf") && Array.isArray(value)) {
      const cleaned = value
        .filter((v) => !(v && typeof v === "object" && "$ref" in v))
        .map((v) => sanitizeSchemaForGemini(v, depth + 1));
      if (cleaned.length === 0) {
        result["type"] = "object";
      } else if (cleaned.length === 1) {
        Object.assign(result, cleaned[0] as Record<string, unknown>);
      } else {
        result[key] = cleaned;
      }
      continue;
    }

    if (value && typeof value === "object" && !Array.isArray(value)) {
      result[key] = sanitizeSchemaForGemini(value, depth + 1);
    } else {
      result[key] = value;
    }
  }

  return result;
}

function ensureObjectSchema(params: unknown): unknown {
  if (!params || typeof params !== "object") return { type: "object" };
  const obj = params as Record<string, unknown>;
  if (!obj["type"]) return { ...obj, type: "object" };
  return obj;
}
