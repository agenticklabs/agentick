/**
 * Module augmentation — the modality executors reach tool handlers as
 * `ctx.images` / `ctx.embeddings`, through the `ctxExtensions` seam for
 * optional harnesses not every deployment mounts (the `sandbox` precedent).
 * The app folds the executors into `ctxExtensions`; this types the slots.
 */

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
