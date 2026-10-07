import { describe, expect, it } from "vitest";

import { createRenderPass } from "@agentick/compiler";

import { stubKnobsHarness } from "../testing/index.js";

describe("KnobsHarness as a placement source and a context contributor", () => {
  it("reports the render's declared, non-inline knobs nothing placed", () => {
    const knobs = stubKnobsHarness();
    const pass = createRenderPass();
    expect(knobs.placement.unplaced(pass)).toBeUndefined();
    const { knob } = knobs.agentContext(pass);
    knob("verbose", false);
    knob("collapsed", false, { inline: true });
    expect(knobs.placement.key).toBe("knobs");
    expect(knobs.placement.unplaced(pass)).toMatchObject({
      count: 1,
      message: expect.stringContaining("verbose"),
    });
  });

  it("ctx.knob returns initial until its render commits, then the stored value", async () => {
    const knobs = stubKnobsHarness();
    const pass = createRenderPass();
    expect(knobs.agentContext(pass).knob("mode", "fast", { options: ["fast", "careful"] })).toBe(
      "fast",
    );
    expect(knobs.list()).toEqual([]);
    knobs.commitRender(pass);
    await knobs.set("mode", "careful");
    expect(knobs.agentContext().knob("mode", "fast")).toBe("careful");
    expect(knobs.list().find((k) => k.id === "mode")?.options).toEqual(["fast", "careful"]);
  });
});
