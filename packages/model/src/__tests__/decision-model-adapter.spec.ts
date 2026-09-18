import { describe, expect, it } from "vitest";
import { SPEC_VERSION, decisions } from "@agentick/spec";

import { defineDecisionModelAdapter } from "../decision-model-adapter.js";

describe("defineDecisionModelAdapter", () => {
  const adapter = defineDecisionModelAdapter({
    provider: "stub",
    target: { kind: "decision-model", provider: "stub", modelId: "d-1" },
    decide: async (input) => ({
      answers: Object.fromEntries(
        Object.keys(input.questions).map((name) => [name, { type: "noul", probability: 0.25 }]),
      ) as never,
      usage: { inputTokens: 40, outputTokens: 3, totalTokens: 43 },
      model: "d-1.13.0",
    }),
  });

  it("frames the wire answer as an ExecutionResult: spec version, a json block, usage, the resolved model", async () => {
    const result = await adapter.decide({
      state: "hello",
      questions: { spam: decisions.noul("Spam?") },
    });
    expect(result.specVersion).toBe(SPEC_VERSION);
    expect(result.answers.spam).toEqual({ type: "noul", probability: 0.25 });
    expect(result.output).toEqual([
      { type: "json", data: { spam: { type: "noul", probability: 0.25 } } },
    ]);
    expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 3, totalTokens: 43 });
    expect(result.finishMetadata).toEqual({ model: "d-1.13.0" });
  });

  it("is a frozen adapter the app's slot recognises, carrying the provider's error map only when given", () => {
    expect(Object.isFrozen(adapter)).toBe(true);
    expect(adapter.mapProviderError).toBeUndefined();
    expect(adapter.provider).toBe("stub");
    expect(adapter.target.kind).toBe("decision-model");
  });
});
