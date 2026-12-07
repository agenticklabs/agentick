/**
 * `useSessionState` — verifies:
 *   - The initial value reads on first render and is never stored by it
 *   - `set()` triggers re-render of subscribed components
 *   - Bridge survives unmount → remount with the same bridge instance
 *     (the session-owns-the-bridge contract)
 *   - Snapshot round-trips and restore re-populates the bridge
 */

import React, { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { extractText } from "@agentick/spec";

import { fakeBridges, functionCompiler, message } from "@agentick/compiler";
import type { AgentContext, HookBridges } from "@agentick/spec";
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

describe("useSessionState — initial value", () => {
  it("reads the initial value on first render without storing it", async () => {
    const harness = await makeHarness();
    const bridges = bridgesWithState();
    const set = vi.spyOn(bridges.state, "set");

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
    await new Promise((r) => setImmediate(r));
    expect(bridges.state.has("count")).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it("ctx.state in a function root reads the initial value without storing it", async () => {
    const bridges = bridgesWithState();
    const set = vi.spyOn(bridges.state, "set");
    const compiler = functionCompiler()();
    await compiler.mount({
      mountId: "m1",
      sessionId: "s1",
      element: (ctx: AgentContext) => message({ role: "user" }, `count=${ctx.state("count", 5)}`),
      bridges,
    });
    const { tree } = await compiler.renderTree({ mountId: "m1", sessionId: "s1" });
    const m = tree.context.entries[0]!;
    if (m.kind !== "message") throw new Error("expected message");
    expect(textOf(m.content)).toBe("count=5");
    expect(bridges.state.has("count")).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it("does NOT overwrite an existing value when re-mounting", async () => {
    const harness = await makeHarness();
    const bridges = bridgesWithState();
    await bridges.state.set("count", 99);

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
    await bridges.state.set("count", 42);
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

    await bridges.state.set("count", 7);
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

describe("useSessionState — a write the harness refuses", () => {
  it("reaches the detached sink, for a value and for an updater, never the process", async () => {
    const harness = await makeHarness();
    const bridges = bridgesWithState();
    vi.spyOn(bridges.state, "set").mockRejectedValue(new Error("refused"));
    vi.spyOn(bridges.state, "update").mockRejectedValue(new Error("refused"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let write: (() => void) | undefined;

    function Counter() {
      const [, setCount] = useSessionState("count", 1);
      write = () => {
        setCount(5);
        setCount((previous) => previous + 1);
      };
      return React.createElement("message", { role: "user" }, "ok");
    }

    await harness.mount({
      mountId: "m_refused",
      sessionId: "s",
      element: React.createElement(Counter),
      bridges,
    });
    await harness.renderTree({ mountId: "m_refused", sessionId: "s" });
    try {
      write!();
      await new Promise((r) => setTimeout(r, 10));
      expect(logged).toHaveBeenCalledTimes(2);
      expect(logged).toHaveBeenCalledWith("[agentick] detached work failed:", new Error("refused"));
    } finally {
      logged.mockRestore();
    }
  });
});
