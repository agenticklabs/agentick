import type { ReactElement } from "react";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { Elicit } from "@agentick/spec";
import {
  createApp,
  createTool,
  defineTimeline,
  System,
  type AppHarness,
  type Delegation,
} from "agentick";
import { scriptedAdapter } from "agentick/testing";

describe("agentick surface", () => {
  it("accepts the bundled namespace slots on createApp", () => {
    const build = () =>
      createApp(<System>x</System>, {
        model: scriptedAdapter("ok"),
        timeline: defineTimeline(),
        knobs: {},
        state: {},
      });
    expectTypeOf(build).returns.resolves.toEqualTypeOf<AppHarness<unknown, ReactElement>>();
  });

  it("rejects an unknown slot", () => {
    const build = () =>
      // @ts-expect-error — negative control: proves the positive case is not vacuous
      createApp(<System>x</System>, { model: scriptedAdapter("ok"), notASlot: {} });
    expectTypeOf(build).toBeFunction();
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

  it("runs a send and exposes session.knobs", async () => {
    const app = await createApp(<System>x</System>, { model: scriptedAdapter("ok") });
    const session = await app.createSession();
    expectTypeOf(session.knobs.set).toBeFunction();
    const handle = await session.send({ messages: [{ role: "user", content: "Hi" }] });
    expect((await handle.result).response).toBe("ok");
    await app.closeApp();
  });
});
