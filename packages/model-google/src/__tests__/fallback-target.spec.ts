import { describe, expect, it } from "vitest";
import { generate, generateStream, withFallback } from "@agentick/model";
import * as blocks from "@agentick/spec/blocks";

import { google } from "../index.js";
import {
  StubGoogleClient,
  asClient,
  mkResponse,
  mkTextChunk,
  throwingClient,
} from "../testing/index.js";

const MESSAGES = [{ role: "user" as const, content: [blocks.text("hi")] }];
const UNAVAILABLE = Object.assign(new Error("model overloaded"), { status: 503 });

describe("a fallback between Gemini models", () => {
  it("asks for the fallback's model, not the primary's", async () => {
    const stub = new StubGoogleClient([
      { kind: "non-streaming", response: mkResponse({ text: "ok", model: "gemini-3.7-flash" }) },
    ]);
    const model = withFallback(
      google("gemini-3.8-flash", { client: throwingClient(UNAVAILABLE) }),
      google("gemini-3.7-flash", { client: asClient(stub) }),
    );

    await generate({ model, messages: MESSAGES });

    expect(stub.calls.map((c) => c.params.model)).toEqual(["gemini-3.7-flash"]);
  });

  it("asks for the fallback's model when streaming", async () => {
    const stub = new StubGoogleClient([
      { kind: "streaming", chunks: [mkTextChunk("ok", "gemini-3.7-flash")] },
    ]);
    const model = withFallback(
      google("gemini-3.8-flash", { client: throwingClient(UNAVAILABLE), stream: true }),
      google("gemini-3.7-flash", { client: asClient(stub), stream: true }),
    );

    const handle = generateStream({ model, messages: MESSAGES });
    for await (const _ of handle.stream);
    await handle.result;

    expect(stub.calls.map((c) => c.params.model)).toEqual(["gemini-3.7-flash"]);
  });

  it("keeps a target the session set for the primary", async () => {
    const stub = new StubGoogleClient([
      { kind: "non-streaming", response: mkResponse({ text: "ok", model: "gemini-3.8-flash" }) },
    ]);
    const primary = google("gemini-3.8-flash", { client: asClient(stub) });
    const model = withFallback(
      primary,
      google("gemini-3.7-flash", { client: throwingClient(UNAVAILABLE) }),
    );
    const target = { ...primary.target, modelId: "gemini-3.8-flash-lite" };

    await model.send(
      model.prepareRequest({ targetInput: { messages: MESSAGES }, target }),
      undefined,
    );

    expect(stub.calls.map((c) => c.params.model)).toEqual(["gemini-3.8-flash-lite"]);
  });
});
