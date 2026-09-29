/**
 * `@agentick/model/testing` — model-layer test doubles.
 *
 * `scriptedAdapter` is the canonical stub `LanguageModelAdapter`,
 * `scriptedDecisions` the canonical stub `DecisionModelAdapter`;
 * spread-override individual hooks for behavior-specific variants
 * (`{ ...scriptedAdapter("x"), openStream: () => { throw ... } }`).
 */

export {
  scriptedAdapter,
  ScriptExhaustedError,
  type ScriptedAdapter,
  type ScriptedAdapterOptions,
  type ScriptedReply,
  type ScriptedStep,
  type ScriptedToolCall,
} from "./scripted-adapter.js";
export {
  scriptedDecisions,
  UnscriptedQuestionError,
  type DecisionScript,
  type ScriptedAnswer,
  type ScriptedDecisions,
  type ScriptedDecisionsOptions,
} from "./scripted-decisions.js";
