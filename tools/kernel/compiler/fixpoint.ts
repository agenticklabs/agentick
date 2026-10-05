import type { Context } from "../runtime/context.ts";
import type { Stores } from "../stores/index.ts";
import { collect, type Collected } from "./collect.ts";
import type { Compiler, RenderContext } from "./ir.ts";

export const MAX_PASSES = 4;

/** Runs after collection (compaction, budget trim, …); returns the store keys it wrote. */
export type PostCollection = (
  collected: Collected,
  ctx: RenderContext,
) => Promise<Iterable<string>>;

export class RenderDidNotConverge extends Error {
  override readonly name = "RenderDidNotConverge";
  constructor(passes: number) {
    super(`render did not converge in ${passes} passes`);
  }
}

/** Re-renders while a post-collection step writes a key the render read. */
export async function renderFixpoint(
  ctx: Context,
  scope: { readonly stores: Stores; readonly sessionId: string },
  compiler: Compiler,
  postCollection: readonly PostCollection[] = [],
): Promise<Collected> {
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const rctx: RenderContext = Object.freeze({ ...ctx, ...scope, reads: new Set<string>() });
    const collected = await collect(await compiler.render(rctx), rctx);
    let invalidated = false;
    for (const step of postCollection) {
      for (const key of await step(collected, rctx)) invalidated ||= rctx.reads.has(key);
    }
    if (!invalidated) return collected;
  }
  throw new RenderDidNotConverge(MAX_PASSES);
}
