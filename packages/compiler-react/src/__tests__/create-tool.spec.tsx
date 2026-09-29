import React from "react";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createTool as createCoreTool } from "@agentick/tool";
import { fakeToolHandlerCtx } from "@agentick/tool/testing";

import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import {
  toJsonSchema,
  type HookBridges,
  type ToolBridge,
  type ToolDeclaration,
  type ToolHandler,
  type Validator,
} from "@agentick/spec";
import { fakeBridges } from "@agentick/compiler";

import { Tool, createTool } from "../react/create-tool.js";
import { CompilerHarness } from "../harness/compiler-harness.js";

function spyToolBridge() {
  const entries = new Map<string, { handler: ToolHandler; validator?: Validator }>();
  let registrations = 0;
  const bridge: ToolBridge = {
    register(ref, handler, validator) {
      registrations++;
      entries.set(ref, { handler, ...(validator ? { validator } : {}) });
      return () => entries.delete(ref);
    },
  };
  return { bridge, entries, registrations: () => registrations };
}

let mountSeq = 0;

async function mountTree(element: React.ReactElement, tools?: ToolBridge) {
  const harness = new CompilerHarness(
    "h_create_tool",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
  );
  await harness.ready;
  const mountId = `m${++mountSeq}`;
  const bridges: HookBridges = { ...fakeBridges(), ...(tools ? { tools } : {}) };
  await harness.mount({ mountId, sessionId: "s1", element, bridges });
  const render = () => harness.renderTree({ mountId, sessionId: "s1" });
  const rerender = async (next: React.ReactElement) => {
    await harness.rerender({ mountId, element: next });
    return render();
  };
  return { render, rerender };
}

const call = (handler: ToolHandler, input: unknown = {}) =>
  handler(input, { ctx: fakeToolHandlerCtx({ toolCallId: "tc-1" }), use: {} });

const toolsBlockJson = (tools: readonly ToolDeclaration[] = []) =>
  JSON.stringify(tools.map((t) => ({ ...t, inputSchema: toJsonSchema(t.inputSchema) })));

const TagContext = React.createContext("none");

const Tagged = createTool({
  name: "tagged",
  description: "Report the tree-positional tag.",
  use: () => ({ tag: React.useContext(TagContext) }),
  handler: (_input, { use }) => use.tag,
});

describe("createTool", () => {
  it("returns a component that is also a ToolDefinition", async () => {
    const Weather = createTool({
      name: "get_weather",
      description: "Current weather for a city.",
      inputSchema: z.object({ city: z.string() }),
      handler: async ({ city }) => `Sunny in ${city}`,
    });
    expect(typeof Weather).toBe("function");
    expect(Weather.declaration.name).toBe("get_weather");
    expect(await Weather.handler!({ city: "Lisbon" }, { ctx: fakeToolHandlerCtx(), use: {} })).toBe(
      "Sunny in Lisbon",
    );
  });

  it("contributes a <tool> declaration and attaches the mount's handler", async () => {
    const { bridge, entries } = spyToolBridge();
    const { render } = await mountTree(
      <TagContext.Provider value="alpha">
        <Tagged />
      </TagContext.Provider>,
      bridge,
    );
    const { tree, diagnostics } = await render();

    expect(diagnostics).toEqual([]);
    const declared = tree.declarations?.tools?.[0];
    expect(declared?.name).toBe("tagged");
    expect(declared?.handlerRef).not.toBe(Tagged.declaration.handlerRef);
    expect(await call(entries.get(declared!.handlerRef!)!.handler)).toBe("alpha");
  });

  it("given a core definition, mounts that same definition as a component", async () => {
    const Core = createCoreTool({
      name: "echo",
      description: "Echo.",
      handler: () => "echoed",
    });
    const Echo = createTool(Core);
    expect(Echo.declaration).toBe(Core.declaration);
    expect(Echo.handler).toBe(Core.handler);

    const { bridge, entries } = spyToolBridge();
    const { tree } = await (await mountTree(<Echo />, bridge)).render();
    const declared = tree.declarations?.tools?.[0];
    expect(declared?.name).toBe("echo");
    expect(await call(entries.get(declared!.handlerRef!)!.handler)).toBe("echoed");
  });

  it("props override description for that mount only", async () => {
    const shellFor = (name: string) =>
      createTool({ name, description: "Run a command.", handler: () => "ok" });
    const [ShellEU, ShellUS] = [shellFor("shell_eu"), shellFor("shell_us")];
    const { render } = await mountTree(
      <>
        <ShellEU description="Only for the EU sandbox." />
        <ShellUS />
      </>,
    );
    const { tree } = await render();
    expect(tree.declarations?.tools?.map((t) => [t.name, t.description])).toEqual([
      ["shell_eu", "Only for the EU sandbox."],
      ["shell_us", "Run a command."],
    ]);
  });

  it("renders the <tool> declaration even when no ToolBridge is wired", async () => {
    const { render } = await mountTree(<Tagged />);
    const { tree, diagnostics } = await render();
    expect(diagnostics).toEqual([]);
    expect(tree.declarations?.tools?.[0]?.name).toBe("tagged");
  });

  it("duplicate mount: the surviving mount dispatches with its own use(), and unmounting the dropped one leaves it registered", async () => {
    const { bridge, entries } = spyToolBridge();
    const first = (
      <TagContext.Provider value="first">
        <Tagged />
      </TagContext.Provider>
    );
    const second = (
      <TagContext.Provider value="second">
        <Tagged />
      </TagContext.Provider>
    );
    const { rerender } = await mountTree(
      <>
        {first}
        {second}
      </>,
      bridge,
    );

    const { tree, diagnostics } = await rerender(
      <>
        {first}
        {second}
      </>,
    );
    expect(diagnostics.map((d) => d.code)).toContain("DUPLICATE_TOOL_NAME");
    const survivor = tree.declarations!.tools!;
    expect(survivor).toHaveLength(1);

    await rerender(<>{first}</>);
    expect(await call(entries.get(survivor[0]!.handlerRef!)!.handler)).toBe("first");
  });
});

describe("<Tool> inline", () => {
  function Inline({ suffix }: { readonly suffix: string }) {
    return (
      <Tool
        name="shout"
        description="Shout the input."
        inputSchema={z.object({ text: z.string() })}
        handler={({ text }) => `${text.toUpperCase()}${suffix}`}
      />
    );
  }

  it("re-rendered ten times registers once and yields byte-identical tools-block JSON", async () => {
    const { bridge, registrations } = spyToolBridge();
    const { rerender } = await mountTree(<Inline suffix="!" />, bridge);
    const blocks = new Set<string>();
    for (let i = 0; i < 10; i++) {
      blocks.add(toolsBlockJson((await rerender(<Inline suffix="!" />)).tree.declarations?.tools));
    }
    expect(registrations()).toBe(1);
    expect(blocks.size).toBe(1);
  });

  it("handler sees the latest render's closure", async () => {
    const { bridge, entries } = spyToolBridge();
    const { rerender } = await mountTree(<Inline suffix="!" />, bridge);
    const { tree } = await rerender(<Inline suffix="?!" />);
    const entry = entries.get(tree.declarations!.tools![0]!.handlerRef!)!;
    expect((await entry.validator!.validate({ text: "hi" })).issues).toBeUndefined();
    expect(await call(entry.handler, { text: "hi" })).toBe("HI?!");
  });
});
