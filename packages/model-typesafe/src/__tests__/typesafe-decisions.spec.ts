/**
 * `typesafe.decisions()` over an injected fake client: the request is the wire
 * shape, a noul answer is named as a probability, choice and score pass
 * through, usage and the resolved model ride the result, errors map.
 */

import { describe, expect, it, vi } from "vitest";
import { SPEC_VERSION, decisions, isExecuteError } from "@agentick/spec";
import { APIError, APITimeoutError, APIUserAbortError } from "@typesafe-ai/sdk";

import { mapProviderError, typesafe } from "../index.js";

function fakeClient(answers: Record<string, unknown>) {
  const systemOne = vi.fn(async () => ({
    model: "jev-1.13.0",
    answers,
    usage: { input_tokens: 120, output_tokens: 4 },
  }));
  return { client: { systemOne } as never, systemOne };
}

describe("typesafe.decisions", () => {
  it("sends the wire shape and types the answers from the questions", async () => {
    const { client, systemOne } = fakeClient({
      spam: { type: "noul", noul: 0.05 },
      team: {
        type: "choice",
        choice: "billing",
        confidence: 0.92,
        probabilities: { billing: 0.92, support: 0.08 },
      },
      urgency: {
        type: "score",
        score: 0.4,
        confidence: 0.6,
        legend: { "0": "can wait", "1": "today" },
        probabilities: { "0": 0.6, "1": 0.4 },
      },
    });
    const adapter = typesafe.decisions("jev-latest", { client });
    const questions = {
      spam: decisions.noul("Is this spam?"),
      team: decisions.choice("Which team?", { billing: "money", support: null }),
      urgency: decisions.score("How urgent?", ["can wait", "today"]),
    };

    const result = await adapter.decide({ state: "Where is my invoice?", questions });

    expect(systemOne).toHaveBeenCalledWith(
      { model: "jev-latest", state: "Where is my invoice?", questions },
      undefined,
    );
    expect(result.specVersion).toBe(SPEC_VERSION);
    expect(result.answers.spam).toEqual({ type: "noul", probability: 0.05 });
    expect(result.answers.team.choice).toBe("billing");
    expect(result.answers.team.probabilities.support).toBe(0.08);
    expect(result.answers.urgency.legend["1"]).toBe("today");
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 4, totalTokens: 124 });
    expect(result.finishMetadata).toEqual({ model: "jev-1.13.0" });
    expect(result.output[0]).toMatchObject({ type: "json" });
  });

  it("declares the target: the family, the provider, the 64k window, no media, and a card only when given", () => {
    const bare = typesafe.decisions();
    expect(bare.target).toEqual({
      kind: "decision-model",
      provider: "typesafe",
      modelId: "jev-latest",
      capabilities: { contextWindow: 64_000, media: {} },
    });
    const card = {
      id: "typesafe:jev@2026-09-18",
      currency: "USD" as const,
      perMTok: { input: 42_000, output: 0 },
    };
    expect(typesafe.decisions("jev-1.13.0", { rates: card }).target.rates).toEqual(card);
  });

  it("passes the abort signal through as the SDK's request option", async () => {
    const { client, systemOne } = fakeClient({});
    const controller = new AbortController();
    await typesafe
      .decisions("jev-latest", { client })
      .decide({ state: "x", questions: {} }, controller.signal);
    expect(systemOne).toHaveBeenCalledWith(expect.anything(), { signal: controller.signal });
  });

  it("maps the SDK's errors onto the execute error channel", () => {
    expect(mapProviderError(new APIUserAbortError("stopped"))).toBeInstanceOf(Object);
    expect(mapProviderError(new APIUserAbortError("stopped"))).toMatchObject({
      _tag: "ProviderAborted",
    });
    expect(mapProviderError(new APITimeoutError(1000))).toMatchObject({ _tag: "ProviderTimeout" });
    expect(mapProviderError(new APIError(429, {}, new Headers(), "slow down"))).toMatchObject({
      _tag: "ProviderRejected",
      status: 429,
    });
    expect(isExecuteError(mapProviderError(new Error("boom")))).toBe(true);
  });
});
