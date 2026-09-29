/**
 * `@agentick/model/testing` — model-layer test doubles.
 *
 * `scriptedAdapter` is the canonical stub `LanguageModelAdapter`;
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
