import { describe, expect, it } from "vitest";
import type { MessageTimelineEntry, TimelineEntry } from "@agentick/spec";

import { placeTimeline } from "../placement.js";
import { stubTimelineHarness } from "../testing/index.js";

function entry(
  id: string,
  role: "user" | "assistant",
  visibility?: MessageTimelineEntry["visibility"],
): MessageTimelineEntry {
  return {
    kind: "message",
    message: {
      id,
      role,
      content: [
        {
          type: "text",
          text: id,
        },
      ],
      ts: 0,
    },
    ...(visibility !== undefined ? { visibility } : {}),
  };
}

const ids = (entries: readonly MessageTimelineEntry[]) => entries.map((e) => e.message.id);

describe("placeTimeline", () => {
  const entries: TimelineEntry[] = [
    entry("u1", "user"),
    entry("a1", "assistant"),
    entry("hidden", "user", "log"),
    entry("u2", "user"),
    entry("a2", "assistant"),
  ];

  it("never places log-only entries", () => {
    expect(ids(placeTimeline({ entries, version: 1 }).kept)).toEqual(["u1", "a1", "u2", "a2"]);
  });

  it("applies roles, then filter, then window", () => {
    const placed = placeTimeline(
      { entries, version: 1 },
      {
        roles: ["user"],
        filter: (e) => e.message.id !== "u2",
        window: 1,
      },
    );
    expect(ids(placed.kept)).toEqual(["u1"]);
    expect(placed.budget).toBeNull();
  });

  it("reports the budget when maxTokens is set", () => {
    const placed = placeTimeline({ entries, version: 1 }, { maxTokens: 1, strategy: "truncate" });
    expect(placed.budget?.isCompacted).toBe(true);
    expect(placed.budget?.evictedCount).toBe(placed.evicted.length);
  });
});

describe("TimelineHarness as a placement source and a context contributor", () => {
  it("reports the model-visible entries nothing placed", () => {
    expect(stubTimelineHarness().placement.unplaced()).toBeUndefined();
    const harness = stubTimelineHarness([entry("u1", "user"), entry("hidden", "user", "log")]);
    expect(harness.placement.key).toBe("timeline");
    expect(harness.placement.unplaced()).toMatchObject({ count: 1 });
  });

  it("ctx.history reads the current records", async () => {
    const harness = stubTimelineHarness([entry("u1", "user")]);
    const { history } = harness.agentContext();
    await harness.append(entry("a1", "assistant"));
    expect(history.records.map((r) => (r.kind === "message" ? r.message.id : r.kind))).toEqual([
      "u1",
      "a1",
    ]);
  });
});
