/**
 * `<Knobs />` and `useKnob` integration against the KnobsHarness.
 *
 * Per ADR 26, knobs is a full harness. Bridge-level validation tests
 * live in `@agentick/knobs/src/__tests__/harness.spec.ts` (conformance
 * suite + concrete behavior). The tests here cover the compiler-side
 * integration: useKnob's descriptor registration, momentary reset
 * semantics via lifecycle, `<Knobs />` section rendering, and the
 * knob_set tool round-trip.
 */

import React from "react";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { extractText } from "@agentick/spec";
import type { HookBridges, LifecycleExecutionEnd, MessageEntry } from "@agentick/spec";

import { CompilerHarness } from "@agentick/compiler-react";
import { fakeBridges } from "@agentick/compiler";
import { stubKnobsHarness } from "@agentick/knobs/testing";
import { useKnob } from "@agentick/knobs/react";
import { Knobs } from "@agentick/knobs/react";
import { flush } from "@agentick/compiler-react/testing";

async function makeHarness() {
  const harness = new CompilerHarness(
    "h_knobs",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
  );
  await harness.ready;
  return harness;
}

/**
 * ADR 94: a free-floating `<Section>` is not an entry kind — it lands as an
 * anonymous `grounding` message keeping the section id, its title lowered
 * into the leading line of the first text block.
 */
function sectionOf(
  tree: { context: { entries: readonly MessageEntry[] } },
  id: string,
): MessageEntry | undefined {
  return tree.context.entries.find((e) => e.role === "grounding" && e.id === id);
}

// Local alias for the canonical `extractText` so call sites still read
// `textOf(section.content)`. Use the canonical helper directly in new
// tests.
const textOf = extractText;

// ============================================================================

describe("useKnob — descriptor registration", () => {
  it("registers a descriptor with description + options + valueType", async () => {
    const knobs = stubKnobsHarness();
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    function App() {
      useKnob<string>("mood", "curious", {
        description: "Agent mood",
        options: ["curious", "decisive", "playful"],
        group: "personality",
      });
      return React.createElement("message", { role: "user" }, "ok");
    }

    await harness.mount({
      mountId: "m_reg",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    await harness.renderTree({ mountId: "m_reg", sessionId: "s" });

    const list = knobs.list();
    const mood = list.find((k) => k.id === "mood");
    expect(mood).toMatchObject({
      id: "mood",
      value: "curious",
      description: "Agent mood",
      valueType: "string",
      options: ["curious", "decisive", "playful"],
      group: "personality",
    });
  });

  it("infers valueType from initial when not explicit", async () => {
    const knobs = stubKnobsHarness();
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    function App() {
      useKnob("verbose", false);
      useKnob("limit", 10);
      useKnob("name", "x");
      return React.createElement("message", { role: "user" }, "ok");
    }

    await harness.mount({
      mountId: "m_inf",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    await harness.renderTree({ mountId: "m_inf", sessionId: "s" });

    const list = knobs.list();
    expect(list.find((k) => k.id === "verbose")?.valueType).toBe("boolean");
    expect(list.find((k) => k.id === "limit")?.valueType).toBe("number");
    expect(list.find((k) => k.id === "name")?.valueType).toBe("string");
  });

  it("preserves an existing value on re-registration", async () => {
    const knobs = stubKnobsHarness();
    await knobs.set("mood", "playful"); // Set BEFORE useKnob renders.
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    function App() {
      useKnob<string>("mood", "curious");
      return React.createElement("message", { role: "user" }, "ok");
    }

    await harness.mount({
      mountId: "m_pres",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    await harness.renderTree({ mountId: "m_pres", sessionId: "s" });

    expect(knobs.get("mood")).toBe("playful");
  });
});

describe("useKnob — types, setter, registration", () => {
  it("reads a literal initial as its primitive type and keeps an explicit union", () => {
    function Probe() {
      const [verbose, setVerbose] = useKnob("verbose", false);
      const [mode] = useKnob<"fast" | "careful">("mode", "fast");
      expectTypeOf(verbose).toEqualTypeOf<boolean>();
      expectTypeOf(setVerbose)
        .parameter(0)
        .toEqualTypeOf<boolean | ((previous: boolean) => boolean)>();
      expectTypeOf(mode).toEqualTypeOf<"fast" | "careful">();
      return null;
    }
    void Probe;
  });

  it("the setter accepts an updater of the previous value", async () => {
    const knobs = stubKnobsHarness();
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();
    let bump: (() => void) | undefined;

    function App() {
      const [count, setCount] = useKnob("count", 1);
      bump = () => {
        setCount((previous) => previous + 1);
        setCount((previous) => previous * 10);
      };
      return React.createElement("message", { role: "user" }, `count=${count}`);
    }

    await harness.mount({
      mountId: "m_upd",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    await harness.renderTree({ mountId: "m_upd", sessionId: "s" });
    bump!();
    await flush();
    const { tree } = await harness.renderTree({ mountId: "m_upd", sessionId: "s" });

    expect(knobs.get("count")).toBe(20);
    expect(textOf((tree.context.entries[0] as MessageEntry).content)).toBe("count=20");
  });

  it("declares through the render's commit, never the register command", async () => {
    const knobs = stubKnobsHarness();
    const register = vi.spyOn(knobs, "register");
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    function App() {
      const [verbose] = useKnob("verbose", false, { description: "Verbose output" });
      return React.createElement("message", { role: "user" }, `verbose=${verbose}`);
    }

    await harness.mount({
      mountId: "m_once",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    await harness.renderTree({ mountId: "m_once", sessionId: "s" });
    await knobs.set("verbose", true);
    const { tree } = await harness.renderTree({ mountId: "m_once", sessionId: "s" });

    expect(textOf((tree.context.entries[0] as MessageEntry).content)).toBe("verbose=true");
    expect(knobs.list().map((knob) => knob.id)).toEqual(["verbose"]);
    expect(register).not.toHaveBeenCalled();
  });
});

describe("useKnob — momentary semantics", () => {
  it("resets value to initial at execution-end when momentary", async () => {
    const knobs = stubKnobsHarness();
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    function App() {
      useKnob<boolean>("trigger", false, { momentary: true });
      return React.createElement("message", { role: "user" }, "ok");
    }

    await harness.mount({
      mountId: "m_mom",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    await harness.renderTree({ mountId: "m_mom", sessionId: "s" });

    // Model fires the trigger.
    await knobs.set("trigger", true);
    expect(knobs.get("trigger")).toBe(true);

    // Execution ends → momentary resets via useOnExecutionEnd handler.
    const event: LifecycleExecutionEnd = {
      kind: "execution-end",
      executionId: "e1",
      outcome: "ok",
    };
    await harness.dispatchLifecycle({ mountId: "m_mom", event });
    await flush();
    // The momentary handler fires `void knobs.set(...)`; let the
    // Operation resolve.
    await new Promise((r) => setImmediate(r));
    expect(knobs.get("trigger")).toBe(false);
  });

  it("does NOT reset non-momentary knobs", async () => {
    const knobs = stubKnobsHarness();
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    function App() {
      useKnob<string>("mood", "curious");
      return React.createElement("message", { role: "user" }, "ok");
    }

    await harness.mount({
      mountId: "m_per",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    await harness.renderTree({ mountId: "m_per", sessionId: "s" });

    await knobs.set("mood", "decisive");
    await harness.dispatchLifecycle({
      mountId: "m_per",
      event: { kind: "execution-end", executionId: "e1", outcome: "ok" },
    });
    await flush();
    expect(knobs.get("mood")).toBe("decisive");
  });
});

// ============================================================================
// <Knobs /> — section rendering
// ============================================================================

describe("<Knobs /> — default rendering", () => {
  it("returns null when no knobs are registered", async () => {
    const knobs = stubKnobsHarness();
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    await harness.mount({
      mountId: "m_empty",
      sessionId: "s",
      element: React.createElement(Knobs),
      bridges,
    });
    const { tree } = await harness.renderTree({ mountId: "m_empty", sessionId: "s" });
    expect(tree.context.entries).toEqual([]);
  });

  it("renders the knobs section + knob_set tool when knobs are registered", async () => {
    const knobs = stubKnobsHarness();
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    function App() {
      useKnob<string>("mood", "curious", {
        description: "Agent mood",
        options: ["curious", "decisive"],
      });
      useKnob<boolean>("verbose", false, {
        description: "Verbose output",
        group: "output",
      });
      return React.createElement(Knobs);
    }

    await harness.mount({
      mountId: "m_render",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    const { tree } = await harness.renderTree({ mountId: "m_render", sessionId: "s" });

    const section = sectionOf(tree, "knobs");
    expect(section).toBeTruthy();
    const text = textOf(section!.content);
    expect(text).toContain("knob_set tool");
    expect(text).toContain("mood [select]");
    expect(text).toContain('"curious"');
    expect(text).toContain("Agent mood");
    expect(text).toContain('options: "curious", "decisive"');
    expect(text).toContain("### output");
    expect(text).toContain("verbose [toggle]");

    const setKnobDecl = tree.declarations?.tools?.find((t) => t.name === "knob_set");
    expect(setKnobDecl).toBeTruthy();
  });

  it("hides inline knobs from the section", async () => {
    const knobs = stubKnobsHarness();
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    function App() {
      useKnob<string>("visible", "x", { description: "Visible knob" });
      useKnob<string>("hidden", "y", { description: "Hidden knob", inline: true });
      return React.createElement(Knobs);
    }

    await harness.mount({
      mountId: "m_inline",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    const { tree } = await harness.renderTree({ mountId: "m_inline", sessionId: "s" });

    const text = textOf(sectionOf(tree, "knobs")!.content);
    expect(text).toContain("visible");
    expect(text).not.toContain("hidden [");
    expect(text).toContain("Inline knobs");
  });
});

describe("<Knobs /> — render prop", () => {
  it("delegates section rendering to the children function", async () => {
    const knobs = stubKnobsHarness();
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    function App() {
      useKnob<boolean>("verbose", false);
      return React.createElement(Knobs, {
        children: ({ groups }) =>
          React.createElement(
            "section" as never,
            { id: "custom-knobs", title: "Custom" },
            `Got ${groups.flatMap((g) => g.knobs).length} knob(s)`,
          ),
      });
    }

    await harness.mount({
      mountId: "m_rp",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    const { tree } = await harness.renderTree({ mountId: "m_rp", sessionId: "s" });

    const custom = sectionOf(tree, "custom-knobs");
    expect(custom).toBeTruthy();
    expect(textOf(custom!.content)).toBe("# Custom\nGot 1 knob(s)");
    expect(sectionOf(tree, "knobs")).toBeUndefined();
    expect(tree.declarations?.tools?.some((t) => t.name === "knob_set")).toBe(true);
  });
});

describe("<Knobs /> — reactivity", () => {
  it("section reflects external knob mutations after subscribeAll fires", async () => {
    const knobs = stubKnobsHarness();
    const bridges: HookBridges = { ...fakeBridges(), knobs };
    const harness = await makeHarness();

    function App() {
      useKnob<string>("mood", "curious", {
        description: "Agent mood",
        options: ["curious", "decisive"],
      });
      return React.createElement(Knobs);
    }

    await harness.mount({
      mountId: "m_dispatch",
      sessionId: "s",
      element: React.createElement(App),
      bridges,
    });
    const r1 = await harness.renderTree({ mountId: "m_dispatch", sessionId: "s" });
    expect(textOf(sectionOf(r1.tree, "knobs")!.content)).toContain('mood [select]: "curious"');

    // Simulate external mutation (knob_set tool firing).
    await knobs.set("mood", "decisive");
    await flush();

    const r2 = await harness.renderTree({ mountId: "m_dispatch", sessionId: "s" });
    expect(textOf(sectionOf(r2.tree, "knobs")!.content)).toContain('mood [select]: "decisive"');
  });
});

describe("useKnob — a write the harness refuses", () => {
  async function mountRefusing(element: () => React.ReactElement, mountId: string) {
    const knobs = stubKnobsHarness();
    vi.spyOn(knobs, "set").mockRejectedValue(new Error("vetoed"));
    const harness = await makeHarness();
    await harness.mount({
      mountId,
      sessionId: "s",
      element: React.createElement(element),
      bridges: { ...fakeBridges(), knobs },
    });
    await harness.renderTree({ mountId, sessionId: "s" });
    return harness;
  }

  it("reaches the detached sink from the setter, never the process", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let set: ((value: string) => void) | undefined;
    await mountRefusing(function App() {
      const [, setMood] = useKnob<string>("mood", "curious");
      set = setMood;
      return React.createElement("message", { role: "user" }, "ok");
    }, "m_refused");
    try {
      set!("playful");
      await new Promise((r) => setTimeout(r, 10));
      expect(logged).toHaveBeenCalledWith("[agentick] detached work failed:", new Error("vetoed"));
    } finally {
      logged.mockRestore();
    }
  });

  it("reaches the detached sink from a momentary reset, never the process", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const harness = await mountRefusing(function App() {
      useKnob<boolean>("trigger", false, { momentary: true });
      return React.createElement("message", { role: "user" }, "ok");
    }, "m_refused_momentary");
    try {
      const event: LifecycleExecutionEnd = {
        kind: "execution-end",
        executionId: "e1",
        outcome: "ok",
      };
      await harness.dispatchLifecycle({ mountId: "m_refused_momentary", event });
      await new Promise((r) => setTimeout(r, 10));
      expect(logged).toHaveBeenCalledWith("[agentick] detached work failed:", new Error("vetoed"));
    } finally {
      logged.mockRestore();
    }
  });
});
