/** @jsxImportSource agentick */
import { describe, expect, expectTypeOf, it } from "vitest";
import { createApp, createTool, Model, System, Timeline, Tool, tool } from "agentick";
import {
  createTool as createReactTool,
  System as ReactSystem,
  Timeline as ReactTimeline,
} from "agentick/react";
import { scriptedAdapter } from "agentick/testing";

const Tagged = createTool<unknown, { readonly tag: string }>({
  name: "tagged",
  description: "Report the tag",
  handler: (_input, { use }) => use.tag,
});

const Echo = createTool({
  name: "echo",
  description: "echo",
  exposure: ["model", "dispatch"],
  handler: () => "echoed",
});

describe("agentick JSX types", () => {
  it("rejects React components", () => {
    // @ts-expect-error — a React component returns a ReactElement, not agent nodes
    const reactSystem = () => <ReactSystem>x</ReactSystem>;
    // @ts-expect-error — a React component returns a ReactElement, not agent nodes
    const reactTimeline = () => <ReactTimeline />;
    const own = () => (
      <>
        <System>x</System>
        <Timeline />
      </>
    );
    expectTypeOf(reactSystem).toBeFunction();
    expectTypeOf(reactTimeline).toBeFunction();
    expectTypeOf(own).toBeFunction();
  });

  it("<Tool definition> and tool() take the same options", () => {
    // @ts-expect-error — the definition needs `use`
    const missingJsx = () => <Tool definition={Tagged} />;
    // @ts-expect-error — the definition needs `use`
    const missingCall = () => tool(Tagged);
    const jsxForm = () => <Tool definition={Tagged} use={{ tag: "a" }} />;
    const callForm = () => tool(Tagged, { use: { tag: "a" } });
    expectTypeOf(missingJsx).toBeFunction();
    expectTypeOf(missingCall).toBeFunction();
    expectTypeOf(jsxForm).toBeFunction();
    expectTypeOf(callForm).toBeFunction();
  });
});

describe("a core createTool value in agentick JSX", () => {
  it("is a component taking tool()'s options", () => {
    // @ts-expect-error — the definition needs `use`
    const missing = () => <Tagged />;
    const jsxForm = () => <Tagged use={{ tag: "a" }} description="per mount" />;
    const ReactEcho = createReactTool({ name: "echo", description: "echo" });
    // @ts-expect-error — the React form returns a ReactElement, not agent nodes
    const reactForm = () => <ReactEcho />;
    expectTypeOf(missing).toBeFunction();
    expectTypeOf(jsxForm).toBeFunction();
    expectTypeOf(reactForm).toBeFunction();
  });

  it("<Echo /> mounts the tool", async () => {
    const app = await createApp(
      () => (
        <>
          <System>x</System>
          <Echo />
        </>
      ),
      { model: scriptedAdapter("ok") },
    );
    const session = await app.createSession();
    await (
      await session.send({ messages: [{ role: "user", content: "Hi" }] })
    ).result;
    const content = await session.tools.dispatch("echo", {});
    expect(content[0]).toMatchObject({ type: "text", text: "echoed" });
    await app.closeApp();
  });
});

describe("<Model> in agentick JSX", () => {
  it("the model a <Model> declares answers the step", async () => {
    const fromTree = scriptedAdapter("from the tree");
    const app = await createApp(
      () => (
        <>
          <Model model={fromTree} temperature={0} />
          <System>x</System>
          <Timeline />
        </>
      ),
      { model: scriptedAdapter("from the app") },
    );
    const session = await app.createSession();
    for (const expected of ["from the tree", "from the tree"]) {
      const handle = await session.send({ messages: [{ role: "user", content: "Hi" }] });
      expect((await handle.result).response).toBe(expected);
    }
    await app.close();
  });
});
