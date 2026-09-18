import { typesafeDecisions } from "./typesafe-decisions.js";

/** TypeSafe.ai has one family: `typesafe.decisions(model?, options?)`. */
export const typesafe = { decisions: typesafeDecisions };

export {
  typesafeDecisions,
  mapProviderError,
  CONTEXT_WINDOW,
  DEFAULT_DECISION_MODEL,
  type TypeSafeDecisionClient,
  type TypeSafeDecisionsOptions,
} from "./typesafe-decisions.js";
