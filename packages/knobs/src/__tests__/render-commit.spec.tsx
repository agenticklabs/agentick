/** @jsxImportSource @agentick/compiler */
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { component, fakeBridges, functionCompiler, type AgentComponent } from "@agentick/compiler";
import { CompilerHarness } from "@agentick/compiler-react";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { stubStoreCtx } from "@agentick/store";
import type { AgentContext, AgentNodes, HookBridges, RenderTreeResult } from "@agentick/spec";
import { extractText } from "@agentick/spec";

import { Knobs, knobs as knobsNode } from "../knobs-node.js";
import { Knobs as ReactKnobs, useKnob } from "../react/index.js";
import type { KnobsHarness } from "../harness.js";
import { createKnobStore } from "../store.js";
import { stubKnobsHarness } from "../testing/index.js";

interface Scenario {
  showDetail: boolean;
  knobsFirst: boolean;
  throwAfterDeclaring: boolean;
  duplicateVerbose: boolean;
}

let scenario: Scenario;

beforeEach(() => {
  scenario = {
    showDetail: true,
    knobsFirst: false,
    throwAfterDeclaring: false,
    duplicateVerbose: false,
  };
});

function declareVerbose(ctx: AgentContext): void {
  ctx.knob("verbose", false, { description: "Explain each step" });
  if (scenario.duplicateVerbose) ctx.knob("verbose", true);
  if (scenario.throwAfterDeclaring) throw new Error("render failed");
}

const declareDepth: AgentComponent<void> = (_props, ctx) => {
  ctx.knob("depth", 2, { description: "How deep to go" });
  return null;
};

const detail = component(declareDepth);

function fnRoot(ctx: AgentContext): AgentNodes {
  declareVerbose(ctx);
  const declarer = scenario.showDetail ? detail() : null;
  return scenario.knobsFirst ? [knobsNode(), declarer] : [declarer, knobsNode()];
}

const Detail = component(declareDepth);

function jsxRoot(ctx: AgentContext): AgentNodes {
  declareVerbose(ctx);
  const declarer = scenario.showDetail ? <Detail /> : null;
  return scenario.knobsFirst ? (
    <>
      <Knobs />
      {declarer}
    </>
  ) : (
    <>
      {declarer}
      <Knobs />
    </>
  );
}

function ReactDetail(): null {
  useKnob("depth", 2, { description: "How deep to go" });
  return null;
}

function ReactDuplicate(): null {
  useKnob("verbose", true);
  return null;
}

function ReactAgent(): React.ReactElement {
  useKnob("verbose", false, { description: "Explain each step" });
  if (scenario.throwAfterDeclaring) throw new Error("render failed");
  const duplicate = scenario.duplicateVerbose ? React.createElement(ReactDuplicate) : null;
  const declarer = scenario.showDetail ? React.createElement(ReactDetail) : null;
  const placement = React.createElement(ReactKnobs);
  return scenario.knobsFirst
    ? React.createElement(React.Fragment, null, duplicate, placement, declarer)
    : React.createElement(React.Fragment, null, duplicate, declarer, placement);
}

interface Mounted {
  readonly knobs: KnobsHarness;
  render(): Promise<RenderTreeResult>;
  rerender(element: unknown): Promise<void>;
}

async function mountFunction(
  root: (ctx: AgentContext) => AgentNodes,
  knobs: KnobsHarness,
): Promise<Mounted> {
  const compiler = functionCompiler()();
  await compiler.mount({
    mountId: "m",
    sessionId: "s",
    element: root,
    bridges: { ...fakeBridges(), knobs } as HookBridges,
  });
  return {
    knobs,
    render: () => compiler.renderTree({ mountId: "m", sessionId: "s" }),
    rerender: (element) => compiler.rerender({ mountId: "m", element }),
  };
}

async function mountReact(knobs: KnobsHarness): Promise<Mounted> {
  const compiler = new CompilerHarness(
    "r",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
  );
  await compiler.ready;
  await compiler.mount({
    mountId: "m",
    sessionId: "s",
    element: React.createElement(ReactAgent),
    bridges: { ...fakeBridges(), knobs } as HookBridges,
  });
  return {
    knobs,
    render: () => compiler.renderTree({ mountId: "m", sessionId: "s" }),
    rerender: (element) => compiler.rerender({ mountId: "m", element }),
  };
}

const compilers: readonly (readonly [string, (knobs?: KnobsHarness) => Promise<Mounted>])[] = [
  ["function", (knobs = stubKnobsHarness()) => mountFunction(fnRoot, knobs)],
  ["agentick JSX", (knobs = stubKnobsHarness()) => mountFunction(jsxRoot, knobs)],
  ["React", (knobs = stubKnobsHarness()) => mountReact(knobs)],
];

function request({ tree, diagnostics }: RenderTreeResult) {
  return {
    entries: tree.context.entries.map((entry) => ({
      role: entry.kind === "message" ? entry.role : entry.kind,
      text: entry.kind === "message" ? extractText(entry.content) : "",
    })),
    tools: tree.declarations?.tools?.map((tool) => tool.name) ?? [],
    diagnostics: diagnostics.map(({ code, message }) => ({ code, message })),
  };
}

const knobsSection = (result: RenderTreeResult) => request(result).entries[0]?.text ?? "";

const codes = (result: RenderTreeResult) => result.diagnostics.map((diagnostic) => diagnostic.code);

const declaredAfterPlacement = (result: RenderTreeResult) =>
  result.diagnostics
    .filter((diagnostic) => diagnostic.code === "KNOB_DECLARED_AFTER_PLACEMENT")
    .map((diagnostic) => diagnostic.metadata);

describe.each(compilers)("knobs declared in a render (%s compiler)", (name, mount) => {
  it("keeps a resumed knob no render declares off the section, and restores its value when declared again", async () => {
    const store = createKnobStore();
    const scope = `resume:${name}`;
    const checkpoint = { sessionId: scope, tick: 0, storeCtx: stubStoreCtx() };
    const before = await mount(stubKnobsHarness({}, { store, scope }));
    await before.render();
    await before.knobs.set("depth", 5);
    await before.knobs.persist(checkpoint);

    const resumed = stubKnobsHarness({}, { store, scope });
    await resumed.hydrate(checkpoint);
    const after = await mount(resumed);
    scenario.showDetail = false;
    const off = await after.render();

    expect(knobsSection(off)).not.toContain("depth");
    expect(resumed.list().map((knob) => knob.id)).toEqual(["verbose"]);

    scenario.showDetail = true;
    const on = await after.render();

    expect(knobsSection(on)).toContain("depth");
    expect(resumed.get("depth")).toBe(5);
  });

  it("lists knobs that precede the placement in tree order in the same render, with knob_set, and runs no knobs command", async () => {
    const mounted = await mount();
    const register = vi.spyOn(mounted.knobs, "register");
    const set = vi.spyOn(mounted.knobs, "set");

    const first = await mounted.render();

    expect(knobsSection(first)).toContain("verbose [toggle]: false");
    expect(knobsSection(first)).toContain("depth");
    expect(request(first).tools).toEqual(["knob_set"]);
    expect(mounted.knobs.list().map((knob) => knob.id)).toEqual(["verbose", "depth"]);
    expect(register).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it("releases a knob when its component stops declaring it", async () => {
    const mounted = await mount();
    await mounted.render();
    await mounted.knobs.set("depth", 5);

    scenario.showDetail = false;
    const second = await mounted.render();

    expect(knobsSection(second)).not.toContain("depth");
    expect(mounted.knobs.list().map((knob) => knob.id)).toEqual(["verbose"]);
    expect(mounted.knobs.get("depth")).toBeUndefined();
  });

  it("commits nothing from a render that throws", async () => {
    const mounted = await mount();
    scenario.throwAfterDeclaring = true;

    await expect(mounted.render()).rejects.toThrow("render failed");

    expect(mounted.knobs.list()).toEqual([]);
  });

  it("lists a knob that follows the placement in tree order from the next render, reporting it once per render", async () => {
    const mounted = await mount();
    scenario.knobsFirst = true;
    const reported = [{ id: "depth", reader: 1, after: "verbose" }];

    const first = await mounted.render();

    expect(knobsSection(first)).not.toContain("depth");
    expect(declaredAfterPlacement(first)).toEqual(reported);
    expect(mounted.knobs.list().map((knob) => knob.id)).toEqual(["verbose", "depth"]);

    const second = await mounted.render();

    expect(knobsSection(second)).toContain("depth");
    expect(declaredAfterPlacement(second)).toEqual(reported);
  });

  it("keeps the first of two differing declarations of one id, and reports the second", async () => {
    const mounted = await mount();
    scenario.duplicateVerbose = true;

    const first = await mounted.render();

    expect(codes(first)).toContain("DUPLICATE_KNOB");
    expect(mounted.knobs.list().find((knob) => knob.id === "verbose")?.defaultValue).toBe(false);
  });
});

describe("the three compilers", () => {
  it.each([
    ["declarers before the placement", {}],
    ["a knob after the placement in tree order", { knobsFirst: true }],
    ["a duplicate declaration", { duplicateVerbose: true }],
  ])("render identical requests with %s", async (_name, overrides) => {
    Object.assign(scenario, overrides);
    const perCompiler = [];
    for (const [, mount] of compilers) {
      const mounted = await mount();
      perCompiler.push([request(await mounted.render()), request(await mounted.render())]);
    }
    expect(perCompiler[1]).toEqual(perCompiler[0]);
    expect(perCompiler[2]).toEqual(perCompiler[0]);
  });
});

describe("a React rerender outside renderTree", () => {
  it("renders into its own pass, which never commits", async () => {
    const knobs = stubKnobsHarness();
    const mounted = await mountReact(knobs);
    scenario.showDetail = false;
    await mounted.render();

    scenario.showDetail = true;
    await mounted.rerender(React.createElement(ReactAgent));

    expect(knobs.list().map((knob) => knob.id)).toEqual(["verbose"]);
    await mounted.render();
    expect(knobs.list().map((knob) => knob.id)).toEqual(["verbose", "depth"]);
  });
});
