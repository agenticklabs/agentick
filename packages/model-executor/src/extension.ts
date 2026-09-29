import type {
  DecisionModelExecutorProtocol,
  EmbeddingModelExecutorProtocol,
  ImageModelExecutorProtocol,
  SessionExtension,
} from "@agentick/spec";

export interface ModelFamilies {
  readonly images?: ImageModelExecutorProtocol;
  readonly embeddings?: EmbeddingModelExecutorProtocol;
  readonly decisions?: DecisionModelExecutorProtocol;
}

/** Provides `ctx.images` / `ctx.embeddings` / `ctx.decisions` in every session. */
export function withModelFamilies(families: ModelFamilies): SessionExtension {
  return {
    name: "@agentick/model-executor:families",
    target: "session",
    install(installer) {
      installer.provideToolCtx("images", () => families.images);
      installer.provideToolCtx("embeddings", () => families.embeddings);
      installer.provideToolCtx("decisions", () => families.decisions);
    },
  };
}
