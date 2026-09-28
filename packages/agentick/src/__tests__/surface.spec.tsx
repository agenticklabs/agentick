import type { ReactElement } from "react";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { Elicit } from "@agentick/spec";
import {
  createApp,
  defineTimeline,
  defineTool,
  system,
  tool,
  type AgentFn,
  type AppHarness,
  type Delegation,
} from "agentick";
import { createApp as createReactApp, createTool, System, Tool } from "agentick/react";
import { scriptedAdapter } from "agentick/testing";

const Echo = defineTool({
  name: "echo",
  description: "echo",
  exposure: ["model", "dispatch"],
  handler: async () => [{ type: "text", text: "echoed" }],
});

describe("agentick surface", () => {
  it("accepts the bundled namespace slots from both entries", () => {
    const slots = { timeline: defineTimeline(), knobs: {}, state: {} };
    const build = () => createApp(() => system("x"), { model: scriptedAdapter("ok"), ...slots });
    const buildReact = () =>
      createReactApp(<System>x</System>, { model: scriptedAdapter("ok"), ...slots });
    expectTypeOf(build).returns.resolves.toEqualTypeOf<AppHarness<unknown, AgentFn<unknown>>>();
    expectTypeOf(buildReact).returns.resolves.toEqualTypeOf<AppHarness<unknown, ReactElement>>();
  });

  it("rejects an unknown slot from both entries", () => {
    const build = () =>
      // @ts-expect-error — negative control: proves the positive case is not vacuous
      createApp(() => system("x"), { model: scriptedAdapter("ok"), notASlot: {} });
    const buildReact = () =>
      // @ts-expect-error — negative control: proves the positive case is not vacuous
      createReactApp(<System>x</System>, { model: scriptedAdapter("ok"), notASlot: {} });
    expectTypeOf(build).toBeFunction();
    expectTypeOf(buildReact).toBeFunction();
  });

  it("types each entry's root", () => {
    // @ts-expect-error — the root entry takes a function, not an element
    const elementAtRoot = () => createApp(<System>x</System>);
    // @ts-expect-error — the react entry takes an element, not a function
    const functionAtReact = () => createReactApp(() => system("x"));
    expectTypeOf(elementAtRoot).toBeFunction();
    expectTypeOf(functionAtReact).toBeFunction();
  });

  it("exposes ctx.delegation and ctx.elicit to tool handlers", () => {
    createTool({
      name: "t",
      description: "t",
      handler: async (_input, { ctx }) => {
        expectTypeOf(ctx.delegation).toEqualTypeOf<Delegation | undefined>();
        expectTypeOf(ctx.elicit).toEqualTypeOf<Elicit | undefined>();
        return [];
      },
    });
  });

  it("mounts one core tool definition in both forms", async () => {
    const functionApp = await createApp(() => [system("x"), tool(Echo)], {
      model: scriptedAdapter("ok"),
    });
    const reactApp = await createReactApp(
      <>
        <System>x</System>
        <Tool definition={Echo} />
      </>,
      { model: scriptedAdapter("ok") },
    );
    for (const app of [functionApp, reactApp] as const) {
      const session = await app.createSession();
      const handle = await session.send({ messages: [{ role: "user", content: "Hi" }] });
      expect((await handle.result).response).toBe("ok");
      const content = await session.tools.dispatch("echo", {});
      expect(content[0]).toMatchObject({ type: "text", text: "echoed" });
      await app.closeApp();
    }
  });
});
