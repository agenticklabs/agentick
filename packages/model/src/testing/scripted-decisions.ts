/**
 * `scriptedDecisions` — the canonical scripted `DecisionModelAdapter` double
 * (Meszaros stub tier), built on {@link defineDecisionModelAdapter}. The script
 * maps question names to answers; a question it does not name fails the call.
 */

import type {
  ChoiceQuestion,
  DecideInput,
  DecisionAnswer,
  DecisionModelAdapter,
  DecisionQuestion,
  DecisionQuestions,
  DecisionState,
  ExecutionTarget,
  NoulQuestion,
  ScoreQuestion,
} from "@agentick/spec";

import { defineDecisionModelAdapter } from "../decision-model-adapter.js";

/** Omitted `probabilities` put all the mass on the answer; omitted `confidence` is its probability. */
export type ScriptedAnswer<Q extends DecisionQuestion = DecisionQuestion> = Q extends NoulQuestion
  ? { readonly probability: number }
  : Q extends ChoiceQuestion<infer L>
    ? {
        readonly choice: keyof L & string;
        readonly confidence?: number;
        readonly probabilities?: { readonly [label in keyof L]: number };
      }
    : Q extends ScoreQuestion
      ? {
          readonly score: number;
          readonly confidence?: number;
          /** One per level, in level order. */
          readonly probabilities?: readonly number[];
        }
      : never;

/** Method syntax, so a script can annotate the state it expects: `(state: Refund) => …`. */
type AnswerFromState<A> = { answer(state: DecisionState): A }["answer"];

/** Per question name: an answer, or an answer computed from the state. */
export type DecisionScript<Q extends DecisionQuestions = DecisionQuestions> = {
  readonly [K in keyof Q]?: ScriptedAnswer<Q[K]> | AnswerFromState<ScriptedAnswer<Q[K]>>;
};

export interface ScriptedDecisionsOptions {
  /** Observability identity + default modelId stem. Default "scripted". */
  readonly provider?: string;
  readonly target?: ExecutionTarget;
}

export interface ScriptedDecisions extends DecisionModelAdapter {
  /** Every `DecideInput` the adapter was asked, in order. */
  requests(): readonly DecideInput[];
}

export class UnscriptedQuestionError extends Error {
  override readonly name = "UnscriptedQuestionError";
  constructor(
    readonly question: string,
    readonly scripted: readonly string[],
  ) {
    super(
      `scriptedDecisions: question "${question}" has no scripted answer (scripted: ${scripted.join(", ") || "none"})`,
    );
  }
}

type AnyScriptedAnswer = {
  readonly probability?: number;
  readonly choice?: string;
  readonly score?: number;
  readonly confidence?: number;
  readonly probabilities?: Readonly<Record<string, number>> | readonly number[];
};

function mismatch(name: string, question: DecisionQuestion, expected: string): never {
  throw new TypeError(
    `scriptedDecisions: question "${name}" is a ${question.type} question; script it with \`${expected}\``,
  );
}

function oneHot(keys: readonly string[], hot: string): Record<string, number> {
  return Object.fromEntries(keys.map((key) => [key, key === hot ? 1 : 0]));
}

function answer(
  name: string,
  question: DecisionQuestion,
  scripted: AnyScriptedAnswer,
): DecisionAnswer {
  switch (question.type) {
    case "noul":
      if (scripted.probability === undefined) mismatch(name, question, "{ probability }");
      return { type: "noul", probability: scripted.probability };
    case "choice": {
      const { choice } = scripted;
      if (choice === undefined) mismatch(name, question, "{ choice }");
      const labels = Object.keys(question.criteria);
      if (!labels.includes(choice)) {
        throw new TypeError(
          `scriptedDecisions: "${choice}" is not a label of question "${name}" (${labels.join(", ")})`,
        );
      }
      const probabilities =
        (scripted.probabilities as Record<string, number> | undefined) ?? oneHot(labels, choice);
      return {
        type: "choice",
        choice,
        confidence: scripted.confidence ?? probabilities[choice] ?? 0,
        probabilities,
      };
    }
    case "score": {
      const { score } = scripted;
      if (score === undefined) mismatch(name, question, "{ score }");
      const levels = question.criteria.map((_, index) => String(index));
      const probabilities = scripted.probabilities
        ? Object.fromEntries((scripted.probabilities as readonly number[]).map((p, i) => [i, p]))
        : oneHot(levels, String(Math.round(score)));
      return {
        type: "score",
        score,
        confidence: scripted.confidence ?? Math.max(...Object.values(probabilities)),
        legend: Object.fromEntries(question.criteria.map((level, index) => [index, level])),
        probabilities,
      } as DecisionAnswer;
    }
  }
}

export function scriptedDecisions<Q extends DecisionQuestions = DecisionQuestions>(
  script: DecisionScript<Q>,
  options: ScriptedDecisionsOptions = {},
): ScriptedDecisions {
  const provider = options.provider ?? "scripted";
  const requests: DecideInput[] = [];
  const entries = script as Readonly<
    Record<string, AnyScriptedAnswer | ((state: DecisionState) => AnyScriptedAnswer) | undefined>
  >;

  const adapter = defineDecisionModelAdapter({
    provider,
    target: options.target ?? {
      kind: "decision-model",
      provider,
      modelId: `${provider}-v1`,
    },
    decide: async (input) => {
      requests.push(input);
      const answers = Object.fromEntries(
        Object.entries(input.questions).map(([name, question]) => {
          const entry = entries[name];
          if (entry === undefined) throw new UnscriptedQuestionError(name, Object.keys(entries));
          const scripted = typeof entry === "function" ? entry(input.state) : entry;
          return [name, answer(name, question, scripted)];
        }),
      );
      return { answers: answers as never };
    },
  });

  return Object.freeze({
    ...adapter,
    requests: () => requests,
  });
}
