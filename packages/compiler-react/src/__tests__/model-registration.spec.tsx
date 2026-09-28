/**
 * `<Model>` at the compiler: the IR declares a per-instance ref and the
 * mount's model bridge holds the model behind it. Loop resolution and
 * precedence are proven at the adopter level in
 * `@agentick/app`'s `model-component.spec.tsx`.
 */

import React from "react";
import { describe, expect, it } from "vitest";

import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { InMemoryModelBridge, fakeBridges } from "@agentick/compiler";
import type { HookBridges, RegisteredModel } from "@agentick/spec";

import { Model } from "../react/components/model.js";
import { CompilerHarness } from "../harness/compiler-harness.js";

const modelNamed = (modelId: string): RegisteredModel => ({
  modelExecutor: {} as RegisteredModel["modelExecutor"],
  target: { kind: "language-model", provider: "mock", modelId },
});
const fast = modelNamed("fast");
const deep = modelNamed("deep");

async function mountWith(element: React.ReactElement, bridges: HookBridges) {
  const harness = new CompilerHarness(
    "h_model_reg",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
  );
  await harness.ready;
  await harness.mount({ mountId: "m", sessionId: "s", element, bridges });
  return harness;
}

function externalFlag() {
  let value = false;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next: boolean) => {
      value = next;
      for (const l of listeners) l();
    },
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

const render = (harness: CompilerHarness) => harness.renderTree({ mountId: "m", sessionId: "s" });

describe("<Model> — render-time wiring (ADR 56)", () => {
  it("declares a ref in the IR and registers the model under it", async () => {
    const models = new InMemoryModelBridge();
    const harness = await mountWith(<Model model={fast} temperature={0.2} />, {
      ...fakeBridges(),
      models,
    });
    const { tree, diagnostics } = await render(harness);

    expect(diagnostics).toEqual([]);
    const modelRef = tree.declarations?.model?.modelRef;
    expect(modelRef).toEqual(expect.any(String));
    expect(models.resolve(modelRef!)).toBe(fast);
    expect(tree.config).toEqual({ temperature: 0.2 });
  });

  it("a swapped value keeps the ref and re-registers the new model", async () => {
    const models = new InMemoryModelBridge();
    const hard = externalFlag();
    function Agent() {
      return <Model model={React.useSyncExternalStore(hard.subscribe, hard.get) ? deep : fast} />;
    }
    const harness = await mountWith(<Agent />, { ...fakeBridges(), models });
    const before = (await render(harness)).tree.declarations?.model?.modelRef;
    hard.set(true);
    const after = (await render(harness)).tree.declarations?.model?.modelRef;

    expect(after).toBe(before);
    expect(models.resolve(after!)).toBe(deep);
  });

  it("still declares the ref when no model bridge is wired", async () => {
    const { models: _dropped, ...bridges } = fakeBridges() as HookBridges & { models?: unknown };
    const harness = await mountWith(<Model model={fast} />, bridges as HookBridges);
    const { tree } = await render(harness);
    expect(tree.declarations?.model?.modelRef).toEqual(expect.any(String));
  });

  it("settings without a model tune the step and declare no model", async () => {
    const models = new InMemoryModelBridge();
    const harness = await mountWith(<Model temperature={0} maxOutputTokens={64} />, {
      ...fakeBridges(),
      models,
    });
    const { tree } = await render(harness);
    expect(tree.declarations?.model).toBeUndefined();
    expect(tree.config).toEqual({ temperature: 0, maxOutputTokens: 64 });
    expect(models.current()).toBeUndefined();
  });
});
