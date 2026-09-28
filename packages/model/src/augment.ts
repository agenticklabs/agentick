import type { LanguageModelAdapter } from "./language-model-adapter.js";

declare module "@agentick/spec" {
  interface ModelSources {
    readonly language: LanguageModelAdapter;
  }
}

export {};
