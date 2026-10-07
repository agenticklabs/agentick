import type { Context } from "../runtime/context.ts";
import { timelineKey, type Stores } from "../stores/index.ts";
import { UnstableTree } from "@agentick/spec";
import { collect, type Collected } from "./collect.ts";
import { resolve, type Compiler, type RenderContext } from "./ir.ts";

export const MAX_PASSES = 4;

/** Runs after collection (compaction, budget trim, …); returns the store keys it wrote. */
export type PostCollection = (
  collected: Collected,
  ctx: RenderContext,
) => Promise<Iterable<string>>;

/** Re-renders while a post-collection step writes a key the render read. */
export async function renderFixpoint(
  ctx: Context,
  scope: { readonly stores: Stores; readonly sessionId: string },
  compiler: Compiler,
  postCollection: readonly PostCollection[] = [],
): Promise<Collected> {
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const reads = new Set<string>();
    const snapshot = await scope.stores.timeline.read(scope.sessionId);
    const timeline = { read: () => (reads.add(timelineKey(scope.sessionId)), snapshot) };
    const rctx: RenderContext = Object.freeze({ ...ctx, ...scope, reads, timeline });
    const collected = collect(resolve(await compiler.render(rctx), rctx));
    let invalidated = false;
    for (const step of postCollection) {
      for (const key of await step(collected, rctx)) invalidated ||= reads.has(key);
    }
    if (!invalidated) return collected;
  }
  throw new UnstableTree({ iterations: MAX_PASSES });
}
