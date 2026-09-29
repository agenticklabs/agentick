/**
 * `scriptedAdapter` — the canonical scripted `LanguageModelAdapter` double
 * (Meszaros stub tier), built on {@link defineLanguageModelAdapter} like the
 * shipped adapters. A string answers every call; an array of steps is
 * consumed one per model call.
 */

import {
  SPEC_VERSION,
  type AdapterDelta,
  type ExecutionTarget,
  type LanguageModelExecutionResult,
  type LanguageModelInput,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import {
  defineLanguageModelAdapter,
  type LanguageModelAdapter,
  type StreamAccumulatorView,
} from "../language-model-adapter.js";
import { thinkTagTransform } from "../tag-transforms.js";

export interface ScriptedToolCall {
  readonly name: string;
  readonly input?: Readonly<Record<string, unknown>>;
  /** Default `call_<step>_<index>`. */
  readonly id?: string;
}

export interface ScriptedReply {
  /** A string streams in two chunks; an array streams one chunk per element. */
  readonly text?: string | readonly string[];
  readonly toolCalls?: readonly ScriptedToolCall[];
  /** Pause before each streamed chunk. */
  readonly delayMs?: number;
  /** After the last chunk, keep the call open until it is aborted. */
  readonly holdOpen?: boolean;
}

export type ScriptedStep = string | ScriptedReply;

export interface ScriptedAdapterOptions {
  /** Observability identity + default modelId stem. Default "scripted". */
  readonly provider?: string;
  /** Answer calls past the end of a step array with its last step instead of throwing. */
  readonly repeatLast?: boolean;
  /** Drive `execute()` through `openStream`, as `stream: true` does on the provider adapters. */
  readonly stream?: boolean;
  /**
   * Fail the first N `send`/`openStream` starts with `cause()` — default a
   * 429-shaped Error. Scripted failures consume no step.
   */
  readonly failures?: number;
  readonly cause?: () => unknown;
  /** Prefix the normalized text with `${provider}:` so failover tests can tell adapters apart. */
  readonly tagOutput?: boolean;
  readonly thinkTags?: boolean;
  readonly target?: ExecutionTarget;
}

export class ScriptExhaustedError extends Error {
  override readonly name = "ScriptExhaustedError";
  constructor(readonly steps: number) {
    super(`scriptedAdapter: the script has ${steps} step(s) and model call ${steps + 1} has none`);
  }
}

export interface ScriptedAdapter extends LanguageModelAdapter<Reply, Chunk, LanguageModelInput> {
  /** Total send/openStream starts, scripted failures included. */
  calls(): number;
  /** Every `LanguageModelInput` the adapter was asked to send, in order. */
  requests(): readonly LanguageModelInput[];
}

type ResolvedToolCall = Required<ScriptedToolCall>;

interface Reply {
  readonly text: string;
  readonly toolCalls: readonly ResolvedToolCall[];
}

type Chunk = { readonly text: string } | { readonly toolCall: ResolvedToolCall };

interface Scripted {
  readonly chunks: readonly string[];
  readonly toolCalls: readonly ResolvedToolCall[];
  readonly delayMs: number;
  readonly holdOpen: boolean;
}

function resolveStep(step: ScriptedStep, stepNumber: number): Scripted {
  const reply = typeof step === "string" ? { text: step } : step;
  const text = reply.text ?? "";
  return {
    chunks:
      typeof text === "string"
        ? [text.slice(0, 2), text.slice(2)].filter((chunk) => chunk.length > 0)
        : text,
    toolCalls: (reply.toolCalls ?? []).map((call, index) => ({
      id: call.id ?? `call_${stepNumber}_${index}`,
      name: call.name,
      input: call.input ?? {},
    })),
    delayMs: reply.delayMs ?? 0,
    holdOpen: reply.holdOpen ?? false,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function untilAborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    const abort = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

export function scriptedAdapter(
  script: string | readonly ScriptedStep[],
  options: ScriptedAdapterOptions = {},
): ScriptedAdapter {
  const provider = options.provider ?? "scripted";
  const failures = options.failures ?? 0;
  const cause = options.cause ?? (() => Object.assign(new Error("rate limited"), { status: 429 }));
  const target: ExecutionTarget = options.target ?? {
    kind: "language-model",
    provider,
    modelId: `${provider}-v1`,
    capabilities: { supportsTools: true, supportsStreaming: true, supportsJsonSchema: true },
  };
  const steps = typeof script === "string" ? [script] : script;
  let attempts = 0;
  let consumed = 0;
  const requests: LanguageModelInput[] = [];

  const start = (): Scripted => {
    if (attempts++ < failures) throw cause();
    if (typeof script === "string") return resolveStep(script, 0);
    const index = consumed++;
    if (index < steps.length) return resolveStep(steps[index]!, index);
    if (options.repeatLast && steps.length > 0) return resolveStep(steps.at(-1)!, index);
    throw new ScriptExhaustedError(steps.length);
  };

  const base = defineLanguageModelAdapter<Reply, Chunk, LanguageModelInput>({
    provider,
    target,
    ...(options.stream ? { streamByDefault: true } : {}),
    prepareRequest: (input) => {
      requests.push(input.targetInput);
      return input.targetInput;
    },
    send: async (_request, signal) => {
      const step = start();
      if (step.holdOpen) await untilAborted(signal);
      return { text: step.chunks.join(""), toolCalls: step.toolCalls };
    },
    openStream: async function* (_request, signal) {
      const step = start();
      for (const text of step.chunks) {
        if (step.delayMs > 0) await sleep(step.delayMs);
        if (signal?.aborted) return;
        yield { text };
      }
      for (const toolCall of step.toolCalls) yield { toolCall };
      if (step.holdOpen) await untilAborted(signal);
    },
    mapChunk: (chunk, accum: StreamAccumulatorView): readonly AdapterDelta[] => {
      if ("toolCall" in chunk) {
        const { id: callId, name, input } = chunk.toolCall;
        return [
          { type: "tool-call-start", callId, name, blockIndex: accum.highWaterBlockIndex + 1 },
          { type: "tool-call-delta", callId, delta: JSON.stringify(input) },
          { type: "tool-call-end", callId },
        ];
      }
      return [
        ...(accum.textByBlock.has(0)
          ? []
          : ([{ type: "content-start", blockIndex: 0, blockType: "text" }] as const)),
        { type: "content-delta", blockIndex: 0, delta: chunk.text },
      ];
    },
    reconstructRaw: (accum) => ({
      text: accum.totalText(),
      toolCalls: [...accum.toolCalls.values()].map((call) => ({
        id: call.callId,
        name: call.name,
        input: accum.toolCallInput(call.callId),
      })),
    }),
    normalize: (raw): LanguageModelExecutionResult => {
      const text = options.tagOutput ? `${provider}:${raw.text}` : raw.text;
      const toolUses = raw.toolCalls.map((call) => blocks.toolUse(call.id, call.name, call.input));
      return {
        specVersion: SPEC_VERSION,
        output: [...(text || toolUses.length === 0 ? [blocks.text(text)] : []), ...toolUses],
        ...(toolUses.length > 0 ? { toolCalls: raw.toolCalls } : {}),
        stopReason: toolUses.length > 0 ? "tool_use" : "end",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
    ...(options.thinkTags ? { adapterTransforms: () => [thinkTagTransform()] } : {}),
  });

  return { ...base, calls: () => attempts, requests: () => requests };
}
