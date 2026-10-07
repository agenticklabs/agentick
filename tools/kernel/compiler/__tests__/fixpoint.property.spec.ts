import { describe, expect, it } from "vitest";
import { Owner } from "../../runtime/owner.ts";
import { memoryStores, timelineKey } from "../../stores/index.ts";
import { rootContext } from "../../substrate/memory.ts";
import { UnstableTree } from "@agentick/spec";
import { MAX_PASSES, renderFixpoint, type PostCollection } from "../fixpoint.ts";
import { agent, timeline } from "../ir.ts";

const TRIALS = 500;

function random(seed: number): () => number {
  let state = seed;
  return () => (state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32;
}

function renders() {
  let passes = 0;
  const compiler = agent(() => (passes++, [timeline()]));
  const run = (steps: readonly PostCollection[]) =>
    renderFixpoint(
      rootContext(new Owner("t")),
      { stores: memoryStores(), sessionId: "s1" },
      compiler,
      steps,
    );
  return { run, passes: () => passes };
}

describe("render fixpoint — termination", () => {
  it(`monotone post-collection steps (each only shrinks a measure the render reads) converge within 2 ≤ MAX_PASSES passes: ${TRIALS} random step sets and orders`, async () => {
    const next = random(7);
    for (let trial = 0; trial < TRIALS; trial++) {
      let size = Math.floor(next() * 1_000);
      const steps = Array.from({ length: 1 + Math.floor(next() * 6) }, (): PostCollection => {
        const budget = Math.floor(next() * 1_000);
        return async () => {
          if (size <= budget) return [];
          size = Math.floor(budget * next());
          return [timelineKey("s1")];
        };
      });
      const { run, passes } = renders();
      await run(steps);
      expect(passes()).toBeLessThanOrEqual(Math.min(2, MAX_PASSES));
    }
  });

  it("a non-monotone step (grows then shrinks) never converges and stops at the cap", async () => {
    let size = 10;
    const flip: PostCollection = async () => ((size = size === 10 ? 20 : 10), [timelineKey("s1")]);
    const { run, passes } = renders();
    await expect(run([flip])).rejects.toBeInstanceOf(UnstableTree);
    expect(passes()).toBe(MAX_PASSES);
  });
});
