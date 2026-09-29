/** The modality executors, as `ctx.images` / `ctx.embeddings` / `ctx.decisions`. */

import type {
  DecisionModelExecutorProtocol,
  EmbeddingModelExecutorProtocol,
  ImageModelExecutorProtocol,
} from "@agentick/spec";

declare module "@agentick/spec" {
  interface ToolHandlerCtxExtensions {
    readonly images?: ImageModelExecutorProtocol;
    readonly embeddings?: EmbeddingModelExecutorProtocol;
    /** The decision-model family. */
    readonly decisions?: DecisionModelExecutorProtocol;
  }
}
