import { defineLanguageModelAdapter, type LanguageModelAdapter } from "@agentick/model";
import {
  SPEC_VERSION,
  type AdapterDelta,
  type LanguageModelExecutionResult,
  type LanguageModelInput,
  type LanguageModelStopReason,
  type UsageStats,
} from "@agentick/spec";
import { text } from "@agentick/spec/blocks";

/** A delta, or a pause until `hold` settles, or a provider failure mid-stream. */
export type ScriptStep =
  | AdapterDelta
  | { readonly hold: Promise<unknown> }
  | { readonly fail: unknown };

const usage: UsageStats = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** What the round trip emits before the first provider delta. */
export const started: AdapterDelta = { type: "message-start", role: "assistant" };

export const say = (text: string): AdapterDelta => ({
  type: "content-delta",
  blockIndex: 0,
  delta: text,
});

/** A streamed tool call as a provider adapter emits it: start, argument delta, end, then the call. */
export const call = (
  callId: string,
  name: string,
  input: Readonly<Record<string, unknown>> = {},
): ScriptStep[] => [
  { type: "tool-call-start", callId, name, blockIndex: 1 },
  { type: "tool-call-delta", callId, delta: JSON.stringify(input) },
  { type: "tool-call-end", callId },
  { type: "tool-call", callId, name, input },
];

export const finish = (stopReason: LanguageModelStopReason = "end"): AdapterDelta => ({
  type: "message-end",
  stopReason,
  usage,
});

interface Raw {
  readonly text: string;
  readonly stopReason: LanguageModelStopReason;
  readonly usage: UsageStats;
}

/** A real `LanguageModelAdapter` whose provider stream is the script, delta for delta. */
export interface ScriptedAdapter extends LanguageModelAdapter<
  Raw,
  AdapterDelta,
  LanguageModelInput
> {
  readonly requests: LanguageModelInput[];
  readonly signals: AbortSignal[];
}

// TODO(kernel): fold mid-stream `hold`/`fail` into `@agentick/model/testing`'s scriptedAdapter and delete this double.
/** One turn per model call; the last turn repeats once the script runs out. */
export function scriptedAdapter(turns: readonly (readonly ScriptStep[])[]): ScriptedAdapter {
  const requests: LanguageModelInput[] = [];
  const signals: AbortSignal[] = [];
  const adapter = defineLanguageModelAdapter<Raw, AdapterDelta, LanguageModelInput>({
    provider: "scripted",
    target: { kind: "language-model", provider: "scripted" },
    prepareRequest: (input) => (requests.push(input.targetInput), input.targetInput),
    send: async () => {
      throw new Error("the scripted adapter streams only");
    },
    openStream: (_request, signal = AbortSignal.any([])) => {
      signals.push(signal);
      return play(turns[Math.min(requests.length - 1, turns.length - 1)] ?? [], signal);
    },
    mapChunk: (chunk) => [chunk],
    reconstructRaw: (accum) => ({
      text: accum.totalText(),
      stopReason: accum.stopReason,
      usage: accum.usage,
    }),
    normalize: (raw): LanguageModelExecutionResult => ({
      specVersion: SPEC_VERSION,
      output: [text(raw.text)],
      stopReason: raw.stopReason,
      usage: raw.usage,
    }),
  });
  return { ...adapter, requests, signals };
}

async function* play(
  turn: readonly ScriptStep[],
  signal: AbortSignal,
): AsyncGenerator<AdapterDelta> {
  for (const step of turn) {
    signal.throwIfAborted();
    if ("hold" in step) await Promise.race([step.hold, aborted(signal)]);
    else if ("fail" in step) throw step.fail;
    else yield step;
  }
}

const aborted = (signal: AbortSignal): Promise<never> =>
  new Promise((_resolve, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );
