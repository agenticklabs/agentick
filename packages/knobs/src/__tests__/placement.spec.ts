import { describe, expect, it } from "vitest";

import { stubKnobsHarness } from "../testing/index.js";

describe("KnobsHarness as a placement source and a context contributor", () => {
  it("reports registered, non-inline knobs nothing placed", async () => {
    const knobs = stubKnobsHarness();
    expect(knobs.placement.unplaced()).toBeUndefined();
    const { knob } = knobs.agentContext();
    knob("verbose", false);
    knob("collapsed", false, { inline: true });
    expect(knobs.placement.key).toBe("knobs");
    expect(knobs.placement.unplaced()).toMatchObject({
      count: 1,
      message: expect.stringContaining("verbose"),
    });
  });

  it("ctx.knob registers the first time and returns the current value after", async () => {
    const knobs = stubKnobsHarness();
    const { knob } = knobs.agentContext();
    expect(knob("mode", "fast", { options: ["fast", "careful"] })).toBe("fast");
    await knobs.set({ id: "mode", value: "careful" });
    expect(knob("mode", "fast")).toBe("careful");
    expect(knobs.list().find((k) => k.id === "mode")?.options).toEqual(["fast", "careful"]);
  });
});
