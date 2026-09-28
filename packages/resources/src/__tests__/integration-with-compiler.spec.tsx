import { afterEach, describe, expect, it } from "vitest";

import { fakeBridges, functionCompiler, system, user } from "@agentick/compiler";
import { reactCompiler, System, User } from "@agentick/compiler-react";
import type { CompilerFactory, HookBridges, MessageEntry, RenderedTree } from "@agentick/spec";

import { resources } from "../resources-node.js";
import { Resources } from "../react/resources.js";
import { fakeResources, type FakeResourcesBundle } from "../testing/index.js";

let bundle: FakeResourcesBundle | undefined;
afterEach(async () => {
  await bundle?.close();
  bundle = undefined;
});

async function bridgesWithCatalog(): Promise<HookBridges> {
  bundle = await fakeResources();
  bundle.harness.register("app://notes/a", async () => [], {
    name: "alpha",
    description: "The first.",
  });
  bundle.harness.register("app://notes/b", async () => [], {
    name: "beta",
    description: "The second.",
  });
  return {
    ...fakeBridges(),
    resources: bundle.harness,
  };
}

async function compile(
  compiler: CompilerFactory,
  root: unknown,
  bridges: HookBridges,
): Promise<RenderedTree> {
  const harness = compiler();
  await harness.mount({
    mountId: "m",
    sessionId: "s",
    element: root,
    bridges,
  });
  const { tree } = await harness.renderTree({
    mountId: "m",
    sessionId: "s",
  });
  return tree;
}

const texts = (tree: RenderedTree) =>
  tree.context.entries.map((entry) =>
    (entry as MessageEntry).content.map((b) => (b.type === "text" ? b.text : "")).join(""),
  );

describe("resources() and <Resources> with the real ResourcesHarness", () => {
  it("compile to the same tree, placed where written", async () => {
    const bridges = await bridgesWithCatalog();
    const fn = await compile(
      functionCompiler(),
      () => [system("sys"), resources(), user("the question")],
      bridges,
    );
    const react = await compile(
      reactCompiler(),
      <>
        <System>sys</System>
        <Resources />
        <User>the question</User>
      </>,
      bridges,
    );

    expect(fn.context).toEqual(react.context);
    const placed = texts(fn);
    expect(placed.findIndex((t) => t.includes("app://notes/"))).toBe(1);
    expect(placed.at(-1)).toContain("the question");
  });

  it("hand the render callback the same { catalog, resources } and compile the same", async () => {
    const bridges = await bridgesWithCatalog();
    const seen: unknown[] = [];
    const fn = await compile(
      functionCompiler(),
      () =>
        resources({
          title: "Library",
          render: (placed) => {
            seen.push(placed);
            return placed.resources.map((r) => r.uri).join(", ");
          },
        }),
      bridges,
    );
    const react = await compile(
      reactCompiler(),
      <Resources title="Library">
        {(placed) => {
          seen.push(placed);
          return placed.resources.map((r) => r.uri).join(", ");
        }}
      </Resources>,
      bridges,
    );

    expect(seen[0]).toEqual(seen[1]);
    expect(fn.context).toEqual(react.context);
    expect(texts(fn).join("")).toContain("app://notes/a, app://notes/b");
  });

  it("a render returning null places nothing and claims the key", async () => {
    const bridges = await bridgesWithCatalog();
    const fn = await compile(
      functionCompiler(),
      () => [system("sys"), resources({ render: () => null })],
      bridges,
    );
    const react = await compile(
      reactCompiler(),
      <>
        <System>sys</System>
        <Resources>{() => null}</Resources>
      </>,
      bridges,
    );

    expect(fn.context).toEqual(react.context);
    expect(texts(fn).some((t) => t.includes("app://notes/"))).toBe(false);
  });

  // TODO(render-rule-step3): delete with the default projections.
  it("places the same bytes the default projection appends", async () => {
    const bridges = await bridgesWithCatalog();
    const byDefault = await compile(reactCompiler(), <System>sys</System>, bridges);
    const placed = await compile(functionCompiler(), () => [system("sys"), resources()], bridges);

    expect(texts(placed)).toEqual(texts(byDefault));
  });
});

describe("ResourcesHarness as a placement source", () => {
  it("reports what an unplaced catalog would lose, and nothing when empty", async () => {
    bundle = await fakeResources();
    expect(bundle.harness.placement.key).toBe("resources");
    expect(bundle.harness.placement.unplaced()).toBeUndefined();

    bundle.harness.register("app://a", async () => [], { name: "a" });
    expect(bundle.harness.placement.unplaced()).toMatchObject({ count: 1 });
  });
});
