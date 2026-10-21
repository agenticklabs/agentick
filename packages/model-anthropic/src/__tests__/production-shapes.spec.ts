/**
 * Request and response shapes a long-running chat produces that the Messages API rejects
 * or misreports — each one a fix the Gemini adapter already carried.
 */

import { describe, expect, it } from "vitest";

import type { RawMessageStreamEvent } from "@anthropic-ai/sdk/resources/messages";
import type { ExecutionTarget, LanguageModelMessage } from "@agentick/spec";
import { ProviderAborted, ProviderRejected } from "@agentick/spec";
import { isTransientProviderError } from "@agentick/model";

import { anthropic, mapProviderError } from "../anthropic-adapter.js";
import {
  StubAnthropicClient,
  emptyTree,
  makeExecutor,
  mkContentBlockStartText,
  mkContentBlockStartThinking,
  mkContentBlockStop,
  mkMessage,
  mkMessageDelta,
  mkMessageStartEvent,
  mkMessageStop,
  mkTarget,
  mkTextDelta,
  mkThinkingDelta,
} from "./stub-anthropic-client.js";

const target: ExecutionTarget = {
  kind: "language-model",
  provider: "anthropic",
  modelId: "claude-sonnet-4",
};
const adapter = anthropic("claude-sonnet-4");

function wire(messages: LanguageModelMessage[]) {
  return adapter.prepareRequest({ targetInput: { messages }, target }) as unknown as {
    messages: Array<{
      role: string;
      content: Array<{ type: string; text?: string; tool_use_id?: string; content?: unknown }>;
    }>;
  };
}

const toolUse = (id: string) => ({ type: "tool_use" as const, id, name: "lookup", input: {} });
const toolResult = (id: string, text = "result", isError = false) => ({
  type: "tool_result" as const,
  toolUseId: id,
  content: [{ type: "text" as const, text }],
  ...(isError ? { isError: true } : {}),
});
const text = (t: string) => ({ type: "text" as const, text: t });

const signatureDelta = (index: number, signature: string) =>
  ({
    type: "content_block_delta",
    index,
    delta: { type: "signature_delta", signature },
  }) as RawMessageStreamEvent;

async function streamed(events: RawMessageStreamEvent[]) {
  const stub = new StubAnthropicClient([{ kind: "streaming", events }]);
  const { exec } = await makeExecutor(stub, { stream: true });
  const outcome = await exec.run({ compiled: emptyTree(), target: mkTarget(), tools: [] });
  if (outcome.outcome !== "succeeded") throw new Error(`expected success, got ${outcome.outcome}`);
  return outcome.result;
}

describe("thinking signatures", () => {
  it("keeps a streamed thinking block's signature for the next request", async () => {
    const result = await streamed([
      mkMessageStartEvent({}),
      mkContentBlockStartThinking(0),
      mkThinkingDelta(0, "considering"),
      signatureDelta(0, "sig-"),
      signatureDelta(0, "ab"),
      mkContentBlockStop(0),
      mkContentBlockStartText(1),
      mkTextDelta(1, "answer"),
      mkContentBlockStop(1),
      mkMessageDelta("end_turn", 3),
      mkMessageStop(),
    ]);
    const reasoning = result.output.find((b) => b.type === "reasoning") as {
      providerMetadata?: { anthropic?: { signature?: string } };
    };
    expect(reasoning.providerMetadata?.anthropic?.signature).toBe("sig-ab");
  });

  it("does not replay reasoning Claude did not sign", () => {
    const params = wire([
      { role: "user", content: [text("hi")] },
      {
        role: "assistant",
        content: [{ type: "reasoning", text: "another provider's thoughts" }, text("hello")],
      },
      { role: "user", content: [text("and?")] },
    ]);
    expect(params.messages[1]!.content.map((b) => b.type)).toEqual(["text"]);
  });

  it("replays reasoning Claude signed", () => {
    const params = wire([
      { role: "user", content: [text("hi")] },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "mine",
            providerOptions: { anthropic: { signature: "sig" } as never },
          },
          text("hello"),
        ],
      },
    ]);
    expect(params.messages[1]!.content[0]).toMatchObject({ type: "thinking", signature: "sig" });
  });
});

describe("tool results open the answering message", () => {
  it("moves a caption between two results after them", () => {
    const params = wire([
      { role: "user", content: [text("go")] },
      { role: "assistant", content: [toolUse("a"), toolUse("b")] },
      { role: "user", content: [toolResult("a"), text("caption"), toolResult("b")] },
    ]);
    expect(params.messages[2]!.content.map((b) => b.type)).toEqual([
      "tool_result",
      "tool_result",
      "text",
    ]);
  });

  it("moves a message sent while the tool ran after the result", () => {
    const params = wire([
      { role: "user", content: [text("go")] },
      { role: "assistant", content: [toolUse("a")] },
      { role: "user", content: [text("actually, also check B")] },
      { role: "tool", content: [toolResult("a")] },
    ]);
    expect(params.messages).toHaveLength(3);
    expect(params.messages[2]!.content.map((b) => b.type)).toEqual(["tool_result", "text"]);
  });
});

describe("blank text", () => {
  it("is not sent", () => {
    const params = wire([{ role: "user", content: [text(""), text("  \n"), text("hi")] }]);
    expect(params.messages[0]!.content).toEqual([{ type: "text", text: "hi" }]);
  });

  it("leaves a failed tool's empty result saying it failed", () => {
    const params = wire([
      { role: "user", content: [text("go")] },
      { role: "assistant", content: [toolUse("a")] },
      { role: "user", content: [toolResult("a", " ", true)] },
    ]);
    expect(params.messages[2]!.content[0]).toMatchObject({
      type: "tool_result",
      content: [{ type: "text", text: "Tool failed" }],
    });
  });
});

describe("stop reasons", () => {
  const endingWith = (reason: string | null) => [
    mkMessageStartEvent({}),
    mkContentBlockStartText(0),
    mkTextDelta(0, "partial"),
    mkContentBlockStop(0),
    mkMessageDelta(reason as never, 2),
    mkMessageStop(),
  ];

  it("reports a streamed refusal as content_filter", async () => {
    expect((await streamed(endingWith("refusal"))).stopReason).toBe("content_filter");
  });

  it("reports a streamed pause_turn as other", async () => {
    expect((await streamed(endingWith("pause_turn"))).stopReason).toBe("other");
  });

  it("reports a stream cut before its stop reason as other, not a clean end", async () => {
    const result = await streamed([
      mkMessageStartEvent({}),
      mkContentBlockStartText(0),
      mkTextDelta(0, "partial"),
      mkContentBlockStop(0),
    ]);
    expect(result.stopReason).toBe("other");
  });

  it("reports a full context window as max_tokens", () => {
    const raw = { ...mkMessage({ text: "partial" }), stop_reason: "model_context_window_exceeded" };
    expect(adapter.normalize(raw as never).stopReason).toBe("max_tokens");
  });

  it("reports an unknown stop reason as other", () => {
    const raw = { ...mkMessage({ text: "x" }), stop_reason: "something_new" };
    expect(adapter.normalize(raw as never).stopReason).toBe("other");
  });
});

describe("provider errors", () => {
  it("reports the sentence and type from Anthropic's envelope", () => {
    const error = mapProviderError({
      status: 400,
      error: {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "prompt is too long: 250000 tokens > 200000 maximum",
        },
      },
      message: '400 {"type":"error",...}',
    });
    expect(error).toBeInstanceOf(ProviderRejected);
    expect(error.message).toBe(
      "prompt is too long: 250000 tokens > 200000 maximum [invalid_request_error] (status=400)",
    );
  });

  it("gives a mid-stream overloaded error its status so retry and fallback treat it as transient", () => {
    const error = mapProviderError({
      status: undefined,
      type: "overloaded_error",
      error: { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    });
    expect((error as ProviderRejected).status).toBe(529);
    expect(isTransientProviderError(error)).toBe(true);
  });

  it("reads Bedrock's flat envelope", () => {
    const error = mapProviderError({
      status: 429,
      error: { message: "Too many requests, please wait." },
    });
    expect(error.message).toBe("Too many requests, please wait. (status=429)");
    expect(isTransientProviderError(error)).toBe(true);
  });

  it("reads Vertex's array-wrapped Google envelope", () => {
    const error = mapProviderError({
      status: 429,
      error: [
        {
          error: {
            code: 429,
            message: "Quota exceeded for online_prediction_input_tokens_per_minute_per_base_model.",
            status: "RESOURCE_EXHAUSTED",
          },
        },
      ],
    });
    expect(error.message).toBe(
      "Quota exceeded for online_prediction_input_tokens_per_minute_per_base_model. [RESOURCE_EXHAUSTED] (status=429)",
    );
  });

  it("leaves an abort to the default classification", () => {
    const abort = Object.assign(new Error("Request was aborted."), { name: "AbortError" });
    expect(mapProviderError(abort)).toBeInstanceOf(ProviderAborted);
  });
});

describe("model limits", () => {
  it("declares the window and output limit it was given and asks for that output", () => {
    const sized = anthropic("claude-sonnet-4", {
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
    });
    expect(sized.target.capabilities).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
    });
    const params = sized.prepareRequest({
      targetInput: { messages: [] },
      target: sized.target,
    }) as {
      max_tokens: number;
    };
    expect(params.max_tokens).toBe(64_000);
  });
});

describe("thinking constraints", () => {
  const thinking = (
    config: { type: "enabled"; budget_tokens: number } | { type: "adaptive" },
    options: { maxOutputTokens?: number } = {},
  ) =>
    anthropic("claude-sonnet-4", {
      providerOptions: { anthropic: { thinking: config } },
      ...options,
    });

  function request(
    a: ReturnType<typeof anthropic>,
    messages: LanguageModelMessage[] = [{ role: "user", content: [text("hi")] }],
    parameters: Record<string, unknown> = {},
  ) {
    return a.prepareRequest({
      targetInput: { messages, parameters } as never,
      target: a.target,
    }) as unknown as {
      thinking?: unknown;
      temperature?: number;
      top_p?: number;
      top_k?: number;
      max_tokens: number;
      tool_choice?: unknown;
    };
  }

  it("drops sampling knobs thinking forbids", () => {
    const params = request(thinking({ type: "adaptive" }), undefined, {
      temperature: 0.2,
      topP: 0.9,
    });
    expect(params.thinking).toEqual({ type: "adaptive" });
    expect(params.temperature).toBeUndefined();
    expect(params.top_p).toBeUndefined();
  });

  it("keeps a top_p thinking allows", () => {
    expect(request(thinking({ type: "adaptive" }), undefined, { topP: 0.97 }).top_p).toBe(0.97);
  });

  it("turns thinking off for a forced tool call and keeps the forced call", () => {
    const params = request(thinking({ type: "enabled", budget_tokens: 2048 }), undefined, {
      toolChoice: "required",
    });
    expect(params.thinking).toBeUndefined();
    expect(params.tool_choice).toEqual({ type: "any" });
  });

  it("raises max_tokens past the thinking budget, up to the model's output limit", () => {
    expect(
      request(thinking({ type: "enabled", budget_tokens: 8192 }, { maxOutputTokens: 64_000 }))
        .max_tokens,
    ).toBe(64_000);
    const roomy = anthropic("claude-sonnet-4", {
      maxTokens: 4096,
      maxOutputTokens: 64_000,
      providerOptions: { anthropic: { thinking: { type: "enabled", budget_tokens: 8192 } } },
    });
    expect(request(roomy).max_tokens).toBe(12_288);
  });

  it("turns thinking off to continue a tool turn made without thinking", () => {
    const params = request(thinking({ type: "adaptive" }), [
      { role: "user", content: [text("go")] },
      { role: "assistant", content: [{ type: "reasoning", text: "gemini's" }, toolUse("a")] },
      { role: "user", content: [toolResult("a")] },
    ]);
    expect(params.thinking).toBeUndefined();
  });

  it("keeps thinking on to continue a tool turn Claude thought through", () => {
    const params = request(thinking({ type: "adaptive" }), [
      { role: "user", content: [text("go")] },
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "mine",
            providerOptions: { anthropic: { signature: "sig" } as never },
          },
          toolUse("a"),
        ],
      },
      { role: "user", content: [toolResult("a")] },
    ]);
    expect(params.thinking).toEqual({ type: "adaptive" });
  });
});
