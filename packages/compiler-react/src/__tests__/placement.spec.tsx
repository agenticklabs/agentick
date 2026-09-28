import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import React from "react";

import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { fakeBridges } from "@agentick/compiler";
import type {
  HookBridges,
  PlacementSource,
  SurfacingProvenance,
  TimelineEntry,
} from "@agentick/spec";
import { extractText } from "@agentick/spec";

import { CompilerHarness } from "../harness/compiler-harness.js";
import { Project } from "../react/components/index.js";

let seq = 0;
function msg(text: string, role = "user"): TimelineEntry {
  return {
    kind: "message",
    message: { id: `m${seq++}`, role, content: [{ type: "text", text }], ts: seq },
  } as TimelineEntry;
}

function placementSource(key: string, count: number): PlacementSource {
  return {
    placement: {
      key,
      unplaced: () =>
        count === 0 ? undefined : { message: `${count} ${key} items unplaced.`, count },
    },
  };
}

async function render(
  element: React.ReactNode,
  options: { timeline?: readonly TimelineEntry[]; sources?: Record<string, PlacementSource> } = {},
) {
  const harness = new CompilerHarness(
    `placement-${Math.random()}`,
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
  );
  await harness.ready;
  const mountId = `m_${Math.random()}`;
  const bridges = {
    ...fakeBridges({ timeline: options.timeline ?? [] }),
    ...options.sources,
  } as HookBridges;
  await harness.mount({
    mountId,
    sessionId: "s",
    element,
    bridges,
  });
  return harness.renderTree({ mountId, sessionId: "s" });
}

function entryRows(tree: {
  context: { entries: readonly unknown[] };
  provenance?: { entries?: readonly SurfacingProvenance[] };
}): Array<[string, SurfacingProvenance | undefined]> {
  return tree.context.entries.map((e, i) => [
    extractText((e as { content: never }).content),
    tree.provenance?.entries?.[i],
  ]);
}

describe("placement", () => {
  it("a tree with no placement sends none of the conversation", async () => {
    const { tree } = await render(
      React.createElement("section", { id: "sys", title: "sys" }, "system"),
      {
        timeline: [msg("hello"), msg("hi", "assistant")],
      },
    );

    expect(entryRows(tree)).toEqual([["# sys\nsystem", "authored:content"]]);
  });

  it("places a <Project> at its tree position, interleaved with content", async () => {
    const { tree } = await render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement("section", { id: "a", title: "A" }, "a"),
        React.createElement(
          Project,
          { projectionKey: "timeline" },
          React.createElement("message", { role: "user" }, "MID"),
        ),
        React.createElement("section", { id: "b", title: "B" }, "b"),
      ),
    );

    expect(entryRows(tree)).toEqual([
      ["# A\na", "authored:content"],
      ["MID", "authored:timeline"],
      ["# B\nb", "authored:content"],
    ]);
  });

  it("warns UNPLACED_CONTENT for each source whose key nothing places", async () => {
    const { diagnostics } = await render(React.createElement(React.Fragment, null), {
      sources: {
        a: placementSource("timeline", 3),
        b: placementSource("knobs", 1),
      },
    });

    expect(diagnostics.filter((d) => d.code === "UNPLACED_CONTENT")).toEqual([
      {
        severity: "warning",
        code: "UNPLACED_CONTENT",
        message:
          "3 timeline items unplaced. Place it: `timeline()` in a function root, `<Timeline />` in React.",
        metadata: { key: "timeline", count: 3 },
      },
      {
        severity: "warning",
        code: "UNPLACED_CONTENT",
        message:
          "1 knobs items unplaced. Place it: `knobs()` in a function root, `<Knobs />` in React.",
        metadata: { key: "knobs", count: 1 },
      },
    ]);
  });

  it("an empty placement counts as placed, and a source with nothing to place stays silent", async () => {
    const { tree, diagnostics } = await render(
      React.createElement(Project, { projectionKey: "timeline" }),
      {
        sources: {
          a: placementSource("timeline", 3),
          b: placementSource("resources", 0),
        },
      },
    );

    expect(tree.context.entries).toEqual([]);
    expect(diagnostics.filter((d) => d.code === "UNPLACED_CONTENT")).toEqual([]);
  });

  it("a keyless <project> places nothing and reports MISSING_PROJECTION_KEY", async () => {
    const { tree, diagnostics } = await render(
      React.createElement(
        "project",
        {},
        React.createElement("message", { role: "user" }, "orphan"),
      ),
      { sources: { a: placementSource("timeline", 1) } },
    );

    expect(diagnostics.map((d) => d.code)).toEqual(["MISSING_PROJECTION_KEY", "UNPLACED_CONTENT"]);
    expect(tree.context.entries).toEqual([]);
  });

  it("declares every mounted tool in tree order, tagged authored:tools", async () => {
    const tool = (name: string) =>
      React.createElement("tool", {
        key: name,
        name,
        description: `${name} tool`,
        inputSchema: { type: "object" },
        exposure: ["model"],
        handlerRef: `h/${name}`,
      });
    const { tree } = await render(
      React.createElement(React.Fragment, null, tool("alpha"), tool("beta")),
    );

    expect(tree.declarations?.tools?.map((t) => t.name)).toEqual(["alpha", "beta"]);
    expect(tree.provenance?.tools).toEqual(["authored:tools", "authored:tools"]);
  });
});

describe("@agentick/compiler-react source names no harness slot", () => {
  const forbidden = [
    /bridges\.timeline/,
    /bridges\.resources/,
    /bridges\.mcp/,
    /"mcpServerInfo"/,
    /projectionKey:\s*"(timeline|resources|mcpServers|knobs)"/,
  ];

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sourceFiles(path);
      return /\.tsx?$/.test(name) ? [path] : [];
    });
  }

  it("scans src/** outside __tests__", () => {
    const hits = sourceFiles(join(import.meta.dirname, "..")).flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => forbidden.some((pattern) => pattern.test(line)))
        .map((line) => `${file}: ${line.trim()}`),
    );
    expect(hits).toEqual([]);
  });
});
