/**
 * `google.decisions()` over an injected fake client, then over the real SDK
 * with `fetch` stubbed: the request is Google's wire shape, answers come back
 * in the family's names, blocked input and SDK errors reach the error channel.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { SPEC_VERSION, blocks, decisions, isExecuteError } from "@agentick/spec";

import { google, mapDecisionProviderError } from "../index.js";

function fakeClient(response: Record<string, unknown>) {
  const create = vi.fn(async (_params: unknown, _options?: unknown) => response);
  return { client: { decisions: { create } } as never, create };
}

const questions = {
  spam: decisions.noul("Is this spam?", { true: "unsolicited", false: null }),
  team: decisions.choice("Which team?", { billing: "money", support: null }),
  urgency: decisions.score("How urgent?", ["can wait", { when: "today" }]),
};

const answers = {
  spam: { type: "noul", noul: 0.05, confidence: 0.95 },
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
    legend: { "0": "can wait", "1": '{"when":"today"}' },
    probabilities: { "0": 0.6, "1": 0.4 },
  },
};

describe("google.decisions", () => {
  it("sends Google's wire shape at v1beta", async () => {
    const { client, create } = fakeClient({ answers });
    await google
      .decisions("gemini-decision-1", { client })
      .decide({ state: { subject: "Where is my invoice?" }, questions });

    expect(create).toHaveBeenCalledWith(
      {
        model: "models/gemini-decision-1",
        input: '{"subject":"Where is my invoice?"}',
        questions: {
          spam: {
            type: "noul",
            instructions: "Is this spam?",
            criteria: { true_description: "unsolicited" },
          },
          team: {
            type: "choice",
            instructions: "Which team?",
            criteria: { billing: "money", support: "" },
          },
          urgency: {
            type: "score",
            instructions: "How urgent?",
            criteria: ["can wait", '{"when":"today"}'],
          },
        },
        api_version: "v1beta",
      },
      undefined,
    );
  });

  it("sends media after the state as Google content blocks", async () => {
    const { client, create } = fakeClient({ answers: { spam: answers.spam } });
    await google.decisions("gemini-decision-1", { client }).decide({
      state: "Is this the Hendricks job?",
      media: [
        blocks.image({ type: "base64", data: "AAAA", mimeType: "image/jpeg" }),
        blocks.document(
          { type: "url", url: "https://example.com/quote.pdf" },
          { mimeType: "application/pdf" },
        ),
      ],
      questions: { spam: questions.spam },
    });
    expect(create.mock.calls[0]![0]).toMatchObject({
      input: [
        { type: "text", text: "Is this the Hendricks job?" },
        { type: "image", data: "AAAA", mime_type: "image/jpeg" },
        { type: "document", uri: "https://example.com/quote.pdf", mime_type: "application/pdf" },
      ],
    });
  });

  it("names a question by its key when it has no instructions", async () => {
    const { client, create } = fakeClient({ answers: { is_receipt: answers.spam } });
    await google.decisions("gemini-decision-1", { client }).decide({
      state: "x",
      questions: { is_receipt: { type: "noul" } },
    });
    expect(create.mock.calls[0]![0]).toMatchObject({
      questions: { is_receipt: { type: "noul", instructions: "is_receipt" } },
    });
  });

  it("returns the family's answers, the caller's own legend, and usage", async () => {
    const { client } = fakeClient({
      answers,
      usage: { total_input_tokens: 120, total_output_tokens: 0, total_tokens: 120 },
    });
    const result = await google
      .decisions("gemini-decision-1", { client })
      .decide({ state: "Where is my invoice?", questions });

    expect(result.specVersion).toBe(SPEC_VERSION);
    expect(result.answers.spam).toEqual({ type: "noul", probability: 0.05 });
    expect(result.answers.team).toEqual(answers.team);
    expect(result.answers.urgency.legend).toEqual({ "0": "can wait", "1": { when: "today" } });
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 0, totalTokens: 120 });
  });

  it("rejects blocked input and a missing answer", async () => {
    const blocked = fakeClient({
      prompt_feedback: { block_reason: "SAFETY", block_reason_message: "unsafe input" },
    });
    await expect(
      google.decisions("gemini-decision-1", blocked).decide({ state: "x", questions }),
    ).rejects.toMatchObject({
      _tag: "ProviderRejected",
      message: expect.stringContaining("unsafe input"),
    });

    const partial = fakeClient({ answers: { spam: answers.spam } });
    await expect(
      google.decisions("gemini-decision-1", partial).decide({ state: "x", questions }),
    ).rejects.toMatchObject({
      _tag: "ProviderRejected",
      message: expect.stringContaining('"team"'),
    });
  });

  it("leaves the API version to the SDK on Vertex, and names the model bare as Vertex requires", async () => {
    const { client, create } = fakeClient({ answers: { spam: answers.spam } });
    await google
      .decisions("models/gemini-decision-2", {
        client,
        clientOptions: { vertexai: true, project: "p" },
      })
      .decide({ state: "x", questions: { spam: questions.spam } });
    expect(create.mock.calls[0]![0]).not.toHaveProperty("api_version");
    expect(create.mock.calls[0]![0]).toMatchObject({ model: "gemini-decision-2" });
  });

  it("passes the abort signal through as a request option", async () => {
    const { client, create } = fakeClient({ answers: {} });
    const controller = new AbortController();
    await google
      .decisions("gemini-decision-1", { client })
      .decide({ state: "x", questions: {} }, controller.signal);
    expect(create).toHaveBeenCalledWith(expect.anything(), { signal: controller.signal });
  });

  it("declares the target: family, provider, 262k window, and a card only when given", () => {
    expect(google.decisions().target).toEqual({
      kind: "decision-model",
      provider: "google",
      modelId: "gemini-decision-2",
      capabilities: {
        contextWindow: 262_144,
        media: {
          image: ["base64", "url"],
          document: ["base64", "url"],
          audio: ["base64", "url"],
          video: ["base64", "url"],
          urlSchemes: ["https"],
        },
      },
    });
    const card = {
      id: "google:gemini-decision-1@2026-11",
      currency: "USD" as const,
      perMTok: { input: 100_000, output: 0 },
    };
    expect(google.decisions("gemini-decision-1", { rates: card }).target.rates).toEqual(card);
  });
});

describe("google.decisions over the SDK", () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubFetch(status: number, body: unknown) {
    const fetch = vi.fn(
      async (_input: Request | string) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("posts to the Developer API's v1beta decisions endpoint", async () => {
    const fetch = stubFetch(200, { answers: { spam: answers.spam } });
    const result = await google
      .decisions("gemini-decision-1", { clientOptions: { apiKey: "test-key" } })
      .decide({ state: "x", questions: { spam: questions.spam } });

    const request = fetch.mock.calls[0]![0];
    const url = typeof request === "string" ? request : request.url;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(result.answers.spam).toEqual({ type: "noul", probability: 0.05 });
  });

  it("maps an API error to ProviderRejected with Google's message", async () => {
    stubFetch(404, {
      error: { code: 404, message: "models/gemini-decision-9 is not found", status: "NOT_FOUND" },
    });
    const adapter = google.decisions("gemini-decision-9", {
      clientOptions: { apiKey: "test-key", httpOptions: { retryOptions: { attempts: 1 } } },
    });
    const cause = await adapter
      .decide({ state: "x", questions: { spam: questions.spam } })
      .catch((error: unknown) => error);
    expect(mapDecisionProviderError(cause)).toMatchObject({
      _tag: "ProviderRejected",
      status: 404,
      message: expect.stringContaining("is not found"),
    });
  });

  it("falls back to the default classification for an unknown failure", () => {
    expect(isExecuteError(mapDecisionProviderError(new Error("boom")))).toBe(true);
  });
});
