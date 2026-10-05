import type { ModelAdapter, ModelChunk, ModelRequest } from "./adapter.ts";

export type ScriptStep =
  | ModelChunk
  | { readonly hold: Promise<unknown> }
  | { readonly fail: unknown };

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

export const say = (text: string): ModelChunk => ({ type: "text_delta", text });

export const call = (
  id: string,
  name: string,
  input: Record<string, unknown> = {},
): ScriptStep[] => [
  { type: "tool_use_start", id, name },
  { type: "tool_use_delta", id, json: JSON.stringify(input) },
  { type: "tool_use_complete", id, name, input },
];

export const finish = (stopReason = "end"): ModelChunk => ({ type: "finish", usage, stopReason });

export interface ScriptedAdapter extends ModelAdapter {
  readonly requests: ModelRequest[];
  readonly signals: AbortSignal[];
}

/** One turn per model call; the last turn repeats once the script runs out. */
export function scriptedAdapter(turns: readonly (readonly ScriptStep[])[]): ScriptedAdapter {
  const requests: ModelRequest[] = [];
  const signals: AbortSignal[] = [];
  return {
    requests,
    signals,
    stream(request, signal) {
      const turn = turns[Math.min(requests.length, turns.length - 1)] ?? [];
      requests.push(request);
      signals.push(signal);
      return ReadableStream.from(play(turn, signal));
    },
  };
}

async function* play(turn: readonly ScriptStep[], signal: AbortSignal): AsyncGenerator<ModelChunk> {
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
