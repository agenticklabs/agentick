/**
 * Question constructors for the decision-model family (ADR 112) — the SDK's
 * own argument order, so a call site reads the same with either import.
 */

import type {
  ChoiceLabels,
  ChoiceQuestion,
  DecisionText,
  NoulQuestion,
  ScoreLevels,
  ScoreQuestion,
} from "../data/decisions.js";

const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

/** A yes/no question, answered as a probability. */
export const noul = (
  instructions?: DecisionText,
  criteria?: NoulQuestion["criteria"],
): NoulQuestion => defined({ type: "noul", instructions, criteria });

/** Pick one label; each label may carry a description, or `null` for none. */
export const choice = <const L extends ChoiceLabels>(
  instructions: DecisionText,
  criteria: L,
): ChoiceQuestion<L> => ({
  type: "choice",
  instructions,
  criteria,
});

/** Rate against ordered levels, at least two. */
export const score = <const S extends ScoreLevels>(
  instructions: DecisionText,
  criteria: S,
): ScoreQuestion<S> => ({
  type: "score",
  instructions,
  criteria,
});
