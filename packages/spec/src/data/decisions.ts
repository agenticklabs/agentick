/**
 * The decision-model family: a state and a map of typed questions in,
 * typed answers with probability distributions out. No messages, no text.
 */

import type { MediaBlock } from "./content-blocks.js";
import type { ExecutionResult } from "./execution-result.js";
import type { ProviderOptions } from "./rendered-tree.js";

export type DecisionValue =
  | string
  | number
  | boolean
  | null
  | readonly DecisionValue[]
  | { readonly [key: string]: DecisionValue };

/** What a question, a criterion or a level is described with: text, structured, or nothing. */
export type DecisionText =
  | string
  | readonly DecisionValue[]
  | { readonly [key: string]: DecisionValue }
  | null;

/** What is being judged. Text, or structured content the provider reads as text. */
export type DecisionState =
  | string
  | readonly DecisionValue[]
  | { readonly [key: string]: DecisionValue };

export interface NoulQuestion {
  readonly type: "noul";
  readonly instructions?: DecisionText;
  readonly criteria?: { readonly true?: DecisionText; readonly false?: DecisionText } | null;
}

export type ChoiceLabels = { readonly [label: string]: DecisionText };

export interface ChoiceQuestion<L extends ChoiceLabels = ChoiceLabels> {
  readonly type: "choice";
  readonly instructions?: DecisionText;
  readonly criteria: L;
}

/** Ordered, at least two. */
export type ScoreLevels = readonly [DecisionText, DecisionText, ...DecisionText[]];

export interface ScoreQuestion<S extends ScoreLevels = ScoreLevels> {
  readonly type: "score";
  readonly instructions?: DecisionText;
  readonly criteria: S;
}

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;
export type DecisionQuestions = { readonly [name: string]: DecisionQuestion };

export interface NoulAnswer {
  readonly type: "noul";
  /** P(yes), 0–1. */
  readonly probability: number;
}

export interface ChoiceAnswer<L extends ChoiceLabels = ChoiceLabels> {
  readonly type: "choice";
  readonly choice: keyof L & string;
  /** How concentrated the distribution is on the chosen label, 0–1. */
  readonly confidence: number;
  readonly probabilities: { readonly [label in keyof L]: number };
}

type LevelIndex<S extends ScoreLevels> = number extends S["length"]
  ? number
  : Extract<keyof S, `${number}`>;

export interface ScoreAnswer<S extends ScoreLevels = ScoreLevels> {
  readonly type: "score";
  /** Probability-weighted position across the levels. */
  readonly score: number;
  readonly confidence: number;
  readonly legend: { readonly [level in LevelIndex<S>]: S[level & keyof S] };
  readonly probabilities: { readonly [level in LevelIndex<S>]: number };
}

export type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export type AnswerFor<Q extends DecisionQuestion> = Q extends NoulQuestion
  ? NoulAnswer
  : Q extends ChoiceQuestion<infer L>
    ? ChoiceAnswer<L>
    : Q extends ScoreQuestion<infer S>
      ? ScoreAnswer<S>
      : never;

export interface DecideInput<Q extends DecisionQuestions = DecisionQuestions> {
  readonly state: DecisionState;
  /** Judged with the state, in order after it. Screened against `target.capabilities.media`. */
  readonly media?: readonly MediaBlock[];
  readonly questions: Q;
  readonly providerOptions?: ProviderOptions;
}

export interface DecideResult<
  Q extends DecisionQuestions = DecisionQuestions,
> extends ExecutionResult {
  readonly answers: { readonly [K in keyof Q]: AnswerFor<Q[K]> };
}
