import { describe, expect, it } from "vitest";
import type { AnswerFor, DecideResult } from "../data/decisions.js";
import { choice, noul, score } from "../decisions/index.js";
import { isDecisionModelAdapter } from "../protocol/executor.js";

describe("question constructors", () => {
  it("build the three primitives in the SDK's argument order, dropping what was not given", () => {
    expect(noul("Is this spam?")).toEqual({ type: "noul", instructions: "Is this spam?" });
    expect(noul(undefined, { true: "unsolicited", false: "expected" })).toEqual({
      type: "noul",
      criteria: { true: "unsolicited", false: "expected" },
    });
    expect(choice("Which team?", { billing: "money", support: null })).toEqual({
      type: "choice",
      instructions: "Which team?",
      criteria: { billing: "money", support: null },
    });
    expect(score("How urgent?", ["can wait", "this week", "today"])).toEqual({
      type: "score",
      instructions: "How urgent?",
      criteria: ["can wait", "this week", "today"],
    });
  });

  it("types answers from the questions: a choice is one of its labels, a score legend one entry per level", () => {
    const questions = {
      spam: noul("Is this spam?"),
      team: choice("Which team?", { billing: "money", support: null }),
      urgency: score("How urgent?", ["can wait", "today"]),
    };
    type Answers = DecideResult<typeof questions>["answers"];
    const answers: Answers = {
      spam: { type: "noul", probability: 0.1 },
      team: {
        type: "choice",
        choice: "billing",
        confidence: 0.9,
        probabilities: { billing: 0.9, support: 0.1 },
      },
      urgency: {
        type: "score",
        score: 0.8,
        confidence: 0.7,
        legend: { "0": "can wait", "1": "today" },
        probabilities: { "0": 0.2, "1": 0.8 },
      },
    };
    const label: "billing" | "support" = answers.team.choice;
    const spam: AnswerFor<typeof questions.spam> = answers.spam;
    expect(label).toBe("billing");
    expect(spam.probability).toBe(0.1);
    // @ts-expect-error — a label the question did not offer
    const wrong: Answers["team"]["choice"] = "engineering";
    expect(wrong).toBe("engineering");
  });
});

describe("isDecisionModelAdapter", () => {
  it("is a decide function without a family — an executor is not an adapter", () => {
    expect(isDecisionModelAdapter({ provider: "x", target: {}, decide: async () => ({}) })).toBe(
      true,
    );
    expect(isDecisionModelAdapter({ family: "decision-model", decide: async () => ({}) })).toBe(
      false,
    );
    expect(isDecisionModelAdapter({ generate: async () => ({}) })).toBe(false);
  });
});
