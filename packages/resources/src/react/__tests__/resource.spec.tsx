/**
 * `<Resource>` + the `resources` catalog placement —
 * integration against the REAL `CompilerHarness` + a REAL
 * `ResourcesHarness` bridge (per the modularity rule: cross-harness
 * tests live where their deps live; @agentick/resources/react depends on
 * compiler-react).
 *
 * Verifies:
 *   - rendering `<Resource>` registers a `uri → resolver` binding on the
 *     resources bridge; a read resolves the content.
 *   - the three content sources (static `content`, `resolver` prop,
 *     function child) all resolve.
 *   - the template variant resolves the CONCRETE matched uri.
 *   - unmounting unregisters.
 *   - the catalog reaches the IR only where `<Resources>` places it; an
 *     unplaced catalog logs `UNPLACED_CONTENT`.
 */

import React from "react";
import { describe, expect, it } from "vitest";

import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { fakeBridges } from "@agentick/compiler";
import { CompilerHarness } from "@agentick/compiler-react";
import type { HookBridges, ReconcileDiagnostic } from "@agentick/spec";

import { ResourcesHarness } from "../../harness.js";
import { Resource } from "../resource.js";
import { Resources } from "../resources.js";

async function makeHarness(): Promise<CompilerHarness> {
  const harness = new CompilerHarness(
    `h_resource_${Math.random().toString(36).slice(2)}`,
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
  );
  await harness.ready;
  return harness;
}

function bridgesWith(resources: ResourcesHarness): HookBridges {
  return { ...fakeBridges(), resources } as HookBridges;
}

describe("<Resource> — registration + read", () => {
  it("registers static content and resolves it through the bridge", async () => {
    const resources = new ResourcesHarness(
      "r1",
      new MemoryJournal(),
      new LocalEventBus(),
      new LocalInbox(),
    );
    await resources.ready;
    const harness = await makeHarness();
    await harness.mount({
      mountId: "m1",
      sessionId: "s1",
      element: React.createElement(Resource, {
        uri: "config://app",
        name: "App config",
        mimeType: "application/json",
        content: '{"debug":true}',
      }),
      bridges: bridgesWith(resources),
    });
    await harness.renderTree({ mountId: "m1", sessionId: "s1" });

    expect(resources.has("config://app")).toBe(true);
    const contents = await resources.read("config://app");
    expect(contents).toEqual([
      { uri: "config://app", text: '{"debug":true}', mimeType: "application/json" },
    ]);
  });

  it("resolves via a `resolver` prop and a function child identically", async () => {
    const resources = new ResourcesHarness(
      "r2",
      new MemoryJournal(),
      new LocalEventBus(),
      new LocalInbox(),
    );
    await resources.ready;
    const harness = await makeHarness();
    await harness.mount({
      mountId: "m2",
      sessionId: "s2",
      element: React.createElement(
        React.Fragment,
        null,
        React.createElement(Resource, {
          uri: "prop://x",
          resolver: () => "from-prop",
        }),
        React.createElement(Resource, { uri: "child://y", children: () => "from-child" }),
      ),
      bridges: bridgesWith(resources),
    });
    await harness.renderTree({ mountId: "m2", sessionId: "s2" });

    expect((await resources.read("prop://x"))[0]).toMatchObject({ text: "from-prop" });
    expect((await resources.read("child://y"))[0]).toMatchObject({ text: "from-child" });
  });

  it("template variant resolves the concrete matched uri", async () => {
    const resources = new ResourcesHarness(
      "r3",
      new MemoryJournal(),
      new LocalEventBus(),
      new LocalInbox(),
    );
    await resources.ready;
    const harness = await makeHarness();
    await harness.mount({
      mountId: "m3",
      sessionId: "s3",
      element: React.createElement(Resource, {
        uriTemplate: "file://{name}",
        children: (uri: string) => `read:${uri}`,
      }),
      bridges: bridgesWith(resources),
    });
    await harness.renderTree({ mountId: "m3", sessionId: "s3" });

    const contents = await resources.read("file://readme");
    expect(contents[0]).toMatchObject({ uri: "file://readme", text: "read:file://readme" });
  });

  it("unmounting unregisters the binding", async () => {
    const resources = new ResourcesHarness(
      "r4",
      new MemoryJournal(),
      new LocalEventBus(),
      new LocalInbox(),
    );
    await resources.ready;
    const harness = await makeHarness();
    await harness.mount({
      mountId: "m4",
      sessionId: "s4",
      element: React.createElement(Resource, { uri: "gone://soon", content: "x" }),
      bridges: bridgesWith(resources),
    });
    await harness.renderTree({ mountId: "m4", sessionId: "s4" });
    expect(resources.has("gone://soon")).toBe(true);

    // Re-render with the Resource removed → its useEffect cleanup fires.
    await harness.rerender({ mountId: "m4", element: React.createElement(React.Fragment, null) });
    expect(resources.has("gone://soon")).toBe(false);
  });
});

describe("the resource catalog placement", () => {
  async function renderCatalog(scope: string, placement: React.ReactNode) {
    const resources = new ResourcesHarness(
      scope,
      new MemoryJournal(),
      new LocalEventBus(),
      new LocalInbox(),
    );
    await resources.ready;
    const harness = await makeHarness();
    await harness.mount({
      mountId: scope,
      sessionId: scope,
      element: React.createElement(
        React.Fragment,
        null,
        React.createElement(Resource, {
          uri: "config://app",
          name: "App config",
          description: "Runtime configuration",
        }),
        placement,
      ),
      bridges: bridgesWith(resources),
    });
    const rendered = await harness.renderTree({ mountId: scope, sessionId: scope });
    return {
      ...rendered,
      resources,
    };
  }

  const unplacedKeys = (diagnostics: readonly ReconcileDiagnostic[]) =>
    diagnostics.filter((d) => d.code === "UNPLACED_CONTENT").map((d) => d.metadata?.key);

  it("<Resources> places the catalog as a grounding entry tagged authored:resources", async () => {
    const { tree, diagnostics } = await renderCatalog("r5", React.createElement(Resources));

    const section = tree.context.entries.find(
      (e) => e.role === "grounding" && e.id === "resources-catalog",
    );
    const text = (section!.content[0] as { text?: string }).text ?? "";
    expect(text).toContain("# Available resources");
    expect(text).toContain("config://app");
    expect(text).toContain("Runtime configuration");
    expect(tree.provenance?.entries?.[tree.context.entries.indexOf(section!)]).toBe(
      "authored:resources",
    );
    expect(unplacedKeys(diagnostics)).toEqual([]);
  });

  it("an unplaced catalog reaches the model as nothing and logs UNPLACED_CONTENT", async () => {
    const { tree, diagnostics } = await renderCatalog("r6", null);

    expect(tree.context.entries).toEqual([]);
    expect(unplacedKeys(diagnostics)).toEqual(["resources"]);
  });

  it("<Resources>{() => null}</Resources> places nothing, registers, and stays silent", async () => {
    const { tree, diagnostics, resources } = await renderCatalog(
      "r7",
      React.createElement(Resources, { children: () => null }),
    );

    expect(tree.context.entries).toEqual([]);
    expect(unplacedKeys(diagnostics)).toEqual([]);
    expect(resources.has("config://app")).toBe(true);
  });
});
