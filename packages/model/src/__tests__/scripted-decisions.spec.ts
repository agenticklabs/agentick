import { describe, expect, expectTypeOf, it } from "vitest";
import { decisions, isDecisionModelAdapter } from "@agentick/spec";

import { scriptedDecisions, UnscriptedQuestionError } from "../testing/index.js";

const questions = {
  fraud: decisions.noul("Is this refund request fraudulent?"),
  team: decisions.choice("Which team handles this?", {
    billing: "charges and refunds",
    support: null,
  }),
  urgency: decisions.score("How urgent?", ["can wait", "this week", "today"]),
};

describe("scriptedDecisions", () => {
  it("answers each question type from the script, filling the distribution around the answer", async () => {
    const model = scriptedDecisions<typeof questions>({
      fraud: { probability: 0.92 },
      team: { choice: "billing" },
      urgency: { score: 2 },
    });
    const { answers } = await model.decide({ state: "charged twice", questions });

    expect(answers.fraud).toEqual({ type: "noul", probability: 0.92 });
    expect(answers.team).toEqual({
      type: "choice",
      choice: "billing",
      confidence: 1,
      probabilities: { billing: 1, support: 0 },
    });
    expect(answers.urgency).toEqual({
      type: "score",
      score: 2,
      confidence: 1,
      legend: { 0: "can wait", 1: "this week", 2: "today" },
      probabilities: { 0: 0, 1: 0, 2: 1 },
    });
    expectTypeOf(answers.team.choice).toEqualTypeOf<"billing" | "support">();
  });

  it("keeps a scripted distribution and confidence as given", async () => {
    const model = scriptedDecisions<typeof questions>({
      team: { choice: "support", confidence: 0.4, probabilities: { billing: 0.35, support: 0.65 } },
      urgency: { score: 1.2, probabilities: [0.1, 0.6, 0.3] },
    });
    const { answers } = await model.decide({
      state: "x",
      questions: { team: questions.team, urgency: questions.urgency },
    });

    expect(answers.team).toMatchObject({ confidence: 0.4, probabilities: { support: 0.65 } });
    expect(answers.urgency).toMatchObject({
      score: 1.2,
      confidence: 0.6,
      probabilities: { 0: 0.1, 1: 0.6, 2: 0.3 },
    });
  });

  it("computes an answer from the state when the script entry is a function", async () => {
    const model = scriptedDecisions({
      fraud: (refund: { readonly amount: number }) => ({
        probability: refund.amount > 1000 ? 0.97 : 0.03,
      }),
    });
    const ask = (amount: number) =>
      model.decide({ state: { amount }, questions: { fraud: questions.fraud } });

    expect((await ask(12)).answers.fraud.probability).toBe(0.03);
    expect((await ask(9000)).answers.fraud.probability).toBe(0.97);
  });

  it("records every request in order", async () => {
    const model = scriptedDecisions({ fraud: { probability: 0.5 } });
    await model.decide({ state: "a", questions: { fraud: questions.fraud } });
    await model.decide({ state: "b", questions: { fraud: questions.fraud } });

    expect(model.requests().map((request) => request.state)).toEqual(["a", "b"]);
  });

  it("fails an unscripted question by name, listing what is scripted", async () => {
    const model = scriptedDecisions({ fraud: { probability: 0.5 } });
    const call = model.decide({ state: "x", questions: { team: questions.team } });

    await expect(call).rejects.toBeInstanceOf(UnscriptedQuestionError);
    await expect(call).rejects.toThrow('question "team" has no scripted answer (scripted: fraud)');
  });

  it("rejects an answer of the wrong type or an unknown label", async () => {
    const wrongType = scriptedDecisions({ fraud: { choice: "billing" } });
    await expect(
      wrongType.decide({ state: "x", questions: { fraud: questions.fraud } }),
    ).rejects.toThrow('question "fraud" is a noul question; script it with `{ probability }`');

    const unknownLabel = scriptedDecisions({ team: { choice: "legal" } });
    await expect(
      unknownLabel.decide({ state: "x", questions: { team: questions.team } }),
    ).rejects.toThrow('"legal" is not a label of question "team" (billing, support)');
  });

  it("is a decision-model adapter the app's decisions slot accepts", () => {
    const model = scriptedDecisions({}, { provider: "fraud-model" });
    expect(isDecisionModelAdapter(model)).toBe(true);
    expect(model.target).toEqual({
      kind: "decision-model",
      provider: "fraud-model",
      modelId: "fraud-model-v1",
    });
  });
});
