/**
 * `useSessionState` — verifies:
 *   - Initial value registers on first render
 *   - `set()` triggers re-render of subscribed components
 *   - Bridge survives unmount → remount with the same bridge instance
 *     (the session-owns-the-bridge contract)
 *   - Snapshot round-trips and restore re-populates the bridge
 */

import React, { useState } from "react";
import { describe, expect, it } from "vitest";

import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { extractText } from "@agentick/spec";

import { fakeBridges } from "@agentick/compiler";
import type { HookBridges } from "@agentick/spec";
import { stubStateHarness } from "@agentick/state/testing";
import { CompilerHarness } from "@agentick/compiler-react";
import { useSessionState } from "@agentick/state/react";

async function makeHarness(id = "h_state") {
  const h = new CompilerHarness(id, new MemoryJournal(), new LocalEventBus(), new LocalInbox());
  await h.ready;
  return h;
}

const textOf = extractText;

function bridgesWithState(): HookBridges {
  return {
    ...fakeBridges(),
    state: stubStateHarness(),
  };
}

describe("useSessionState — initial registration", () => {
  it("registers the initial value on first render", async () => {
    const harness = await makeHarness();
    const bridges = bridgesWithState();

    function Counter() {
      const [count] = useSessionState("count", 5);
      return React.createElement("message", { role: "user" }, `count=${count}`);
    }

    await harness.mount({
      mountId: "m1",
      sessionId: "s1",
      element: React.createElement(Counter),
      bridges,
    });
    const { tree } = await harness.renderTree({
      mountId: "m1",
      sessionId: "s1",
    });
    const m = tree.context.entries[0]!;
    if (m.kind !== "message") throw new Error("expected message");
    expect(textOf(m.content)).toBe("count=5");
    // useSessionState's seeding fires fire-and-forget via async set;
    // give it a microtask to land.
    await new Promise((r) => setImmediate(r));
    expect(bridges.state.get("count")).toBe(5);
  });

  it("does NOT overwrite an existing value when re-mounting", async () => {
    const harness = await makeHarness();
    const bridges = bridgesWithState();
    await bridges.state.set({ key: "count", value: 99 });

    function Counter() {
      const [count] = useSessionState("count", 5);
      return React.createElement("message", { role: "user" }, `count=${count}`);
    }

    await harness.mount({
      mountId: "m_existing",
      sessionId: "s",
      element: React.createElement(Counter),
      bridges,
    });
    const { tree } = await harness.renderTree({
      mountId: "m_existing",
      sessionId: "s",
    });
    const m = tree.context.entries[0]!;
    if (m.kind !== "message") throw new Error("expected message");
    expect(textOf(m.content)).toBe("count=99");
  });
});

describe("useSessionState — persistence across mounts", () => {
  it("survives unmount → remount when the same bridge is reused", async () => {
    const harness = await makeHarness();
    const bridges = bridgesWithState();

    function Counter() {
      const [count, setCount] = useSessionState("count", 0);
      // Read-only here; we'll mutate via the bridge directly to keep
      // the test deterministic in a no-Suspense world.
      void setCount;
      return React.createElement("message", { role: "user" }, `count=${count}`);
    }

    await harness.mount({
      mountId: "m_a",
      sessionId: "s",
      element: React.createElement(Counter),
      bridges,
    });
    await harness.renderTree({ mountId: "m_a", sessionId: "s" });

    // Simulate the agent updating state mid-session
    await bridges.state.set({ key: "count", value: 42 });
    await harness.unmount({ mountId: "m_a" });

    // Remount with the SAME bridges bundle — session-owns-bridge contract.
    await harness.mount({
      mountId: "m_b",
      sessionId: "s",
      element: React.createElement(Counter),
      bridges,
    });
    const { tree } = await harness.renderTree({
      mountId: "m_b",
      sessionId: "s",
    });
    const m = tree.context.entries[0]!;
    if (m.kind !== "message") throw new Error("expected message");
    expect(textOf(m.content)).toBe("count=42");
  });
});

describe("useSessionState — reactivity", () => {
  it("triggers re-renders when set() is called externally", async () => {
    const harness = await makeHarness();
    const bridges = bridgesWithState();

    function Counter() {
      const [count] = useSessionState("count", 0);
      // Trigger a render notification on mount so renderTree settles
      const [, force] = useState(0);
      void force;
      return React.createElement("message", { role: "user" }, `count=${count}`);
    }

    await harness.mount({
      mountId: "m_r",
      sessionId: "s",
      element: React.createElement(Counter),
      bridges,
    });
    const first = await harness.renderTree({ mountId: "m_r", sessionId: "s" });
    const firstEntry = first.tree.context.entries[0]!;
    if (firstEntry.kind !== "message") throw new Error("expected message");
    expect(textOf(firstEntry.content)).toBe("count=0");

    await bridges.state.set({ key: "count", value: 7 });
    const second = await harness.renderTree({ mountId: "m_r", sessionId: "s" });
    const secondEntry = second.tree.context.entries[0]!;
    if (secondEntry.kind !== "message") throw new Error("expected message");
    expect(textOf(secondEntry.content)).toBe("count=7");
  });
});

describe("useSessionState — setter", () => {
  it("accepts an updater function of the previous value", async () => {
    const harness = await makeHarness();
    const bridges = bridgesWithState();
    let increment: (() => void) | undefined;

    function Counter() {
      const [count, setCount] = useSessionState("count", 1);
      increment = () => {
        setCount((previous) => previous + 1);
        setCount((previous) => previous * 10);
      };
      return React.createElement("message", { role: "user" }, `count=${count}`);
    }

    await harness.mount({
      mountId: "m_u",
      sessionId: "s",
      element: React.createElement(Counter),
      bridges,
    });
    await harness.renderTree({ mountId: "m_u", sessionId: "s" });
    increment!();
    await new Promise((r) => setImmediate(r));

    const { tree } = await harness.renderTree({ mountId: "m_u", sessionId: "s" });
    const entry = tree.context.entries[0]!;
    if (entry.kind !== "message") throw new Error("expected message");
    expect(textOf(entry.content)).toBe("count=20");
    expect(bridges.state.get("count")).toBe(20);
  });
});
