import { describe, expect, it } from "vitest";
import type { AdapterDelta, ContentBlock } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { StreamedBlockTimes } from "../block-times.js";

const at = (ms: number) => new Date(ms).toISOString();

function observed(events: ReadonlyArray<readonly [number, AdapterDelta]>): StreamedBlockTimes {
  const times = new StreamedBlockTimes();
  for (const [ms, delta] of events) times.observe(delta, ms);
  return times;
}

describe("StreamedBlockTimes", () => {
  it("stamps each block with the first and last event of its own stream", () => {
    const times = observed([
      [1_000, { type: "reasoning-start", blockIndex: 0 }],
      [1_100, { type: "reasoning-delta", blockIndex: 0, delta: "Look up the job" }],
      [3_000, { type: "reasoning-end", blockIndex: 0 }],
      [3_100, { type: "content-start", blockIndex: 1, blockType: "text" }],
      [3_200, { type: "content-delta", blockIndex: 1, delta: "Checking." }],
      [3_400, { type: "content-end", blockIndex: 1 }],
      [3_500, { type: "tool-call-start", callId: "c1", name: "query", blockIndex: 2 }],
      [3_900, { type: "tool-call-end", callId: "c1" }],
    ]);
    const output: ContentBlock[] = [
      blocks.reasoning("Look up the job"),
      blocks.text("Checking."),
      blocks.toolUse("c1", "query", {}),
    ];

    const stamped = times.stamp(output, 9_000);

    expect(stamped.map((b) => [b.type, b.createdAt, b.completedAt])).toEqual([
      ["reasoning", at(1_000), at(3_000)],
      ["text", at(3_100), at(3_400)],
      ["tool_use", at(3_500), at(3_900)],
    ]);
  });

  it("leaves a kind unstamped when its streamed blocks and output blocks do not line up", () => {
    const times = observed([
      [1_000, { type: "content-start", blockIndex: 0, blockType: "text" }],
      [1_100, { type: "content-delta", blockIndex: 0, delta: "a" }],
      [1_200, { type: "content-start", blockIndex: 1, blockType: "text" }],
      [1_300, { type: "content-delta", blockIndex: 1, delta: "b" }],
    ]);

    const [merged] = times.stamp([blocks.text("ab")]);

    expect(merged.createdAt).toBeUndefined();
    expect(merged.completedAt).toBeUndefined();
  });

  it("skips a streamed block that stayed empty, as the output does", () => {
    const times = observed([
      [1_000, { type: "content-start", blockIndex: 0, blockType: "text" }],
      [1_100, { type: "content-end", blockIndex: 0 }],
      [2_000, { type: "content-start", blockIndex: 1, blockType: "text" }],
      [2_100, { type: "content-delta", blockIndex: 1, delta: "Done." }],
      [2_200, { type: "content-end", blockIndex: 1 }],
    ]);

    const [text] = times.stamp([blocks.text("Done.")]);

    expect([text.createdAt, text.completedAt]).toEqual([at(2_000), at(2_200)]);
  });

  it("closes a block whose end never streamed at the response's end, and keeps a time the block already had", () => {
    const times = observed([
      [1_000, { type: "reasoning-start", blockIndex: 0 }],
      [1_100, { type: "reasoning-delta", blockIndex: 0, delta: "…" }],
      [1_200, { type: "tool-call-start", callId: "c1", name: "query", blockIndex: 1 }],
    ]);
    const output: ContentBlock[] = [
      blocks.reasoning("…"),
      { ...blocks.toolUse("c1", "query", {}), createdAt: at(500) },
    ];

    const [reasoning, call] = times.stamp(output, 5_000);

    expect([reasoning.createdAt, reasoning.completedAt]).toEqual([at(1_000), at(5_000)]);
    expect([call.createdAt, call.completedAt]).toEqual([at(500), at(5_000)]);
  });
});
