import React from "react";
import { describe, expect, expectTypeOf, it } from "vitest";

import { createApp as createReactApp } from "../react.js";
import { createApp } from "../create-app.js";
import { guardToolDispatch, system, type GuardFn } from "@agentick/compiler";
import { System, Tool, useAgentContext, useGuardToolDispatch } from "@agentick/compiler-react";
import { scriptedAdapter, scriptedDecisions } from "@agentick/model/testing";
import { defineSandbox, type SandboxBridge } from "@agentick/sandbox";
import { fakeSandboxProvider } from "@agentick/sandbox/testing";
import {
  decisions,
  type AgentContext,
  type DispatchInput,
  type DispatchResult,
  type TreeHandlerCtx,
} from "@agentick/spec";
import { createTool, tool } from "@agentick/tool";

import { jsxProbe } from "./tree-handler-ctx-jsx.js";

const ping = createTool({
  name: "ping",
  description: "Ping",
  handler: async () => "pong",
});

interface Seen {
  fraud?: number;
  sandbox?: SandboxBridge;
  renderSlots: string[];
}

const probeGuard =
  (seen: Seen): GuardFn<DispatchInput, DispatchResult> =>
  async (_call, ctx) => {
    seen.sandbox = ctx.sandbox;
    const { answers } = await ctx.decisions!.decide({
      state: "probe",
      questions: { fraud: decisions.noul() },
    });
    seen.fraud = answers.fraud.probability;
    return "proceed" as const;
  };

const recordRender = (seen: Seen) => (ctx: AgentContext) => {
  seen.renderSlots = ["decisions", "sandbox"].filter((slot) => slot in ctx);
};

function functionProbe(seen: Seen) {
  return (ctx: AgentContext) => {
    recordRender(seen)(ctx);
    return [system("probe"), tool(ping), guardToolDispatch(probeGuard(seen))];
  };
}

function reactProbe(seen: Seen) {
  function Agent() {
    recordRender(seen)(useAgentContext());
    useGuardToolDispatch(probeGuard(seen));
    return (
      <>
        <System>probe</System>
        <Tool definition={ping} />
      </>
    );
  }
  return <Agent />;
}

const forms = [
  ["function", (seen: Seen, options: object) => createApp(functionProbe(seen), options)],
  [
    "agentick JSX",
    (seen: Seen, options: object) =>
      createApp(jsxProbe(probeGuard(seen), ping, recordRender(seen)), options),
  ],
  ["React", (seen: Seen, options: object) => createReactApp(reactProbe(seen), options)],
] as const;

describe("provided ctx slots reach tree handlers", () => {
  it.each(forms)(
    "%s: a tree guard reaches ctx.decisions and ctx.sandbox; render does not",
    async (_form, build) => {
      const seen: Seen = { renderSlots: [] };
      const app = await build(seen, {
        model: scriptedAdapter([{ toolCalls: [{ name: "ping" }] }, "done"]),
        decisions: scriptedDecisions({ fraud: { probability: 0.37 } }),
        sandbox: defineSandbox({ provider: fakeSandboxProvider() }),
      });
      const session = await app.createSession();
      await (
        await session.send({ messages: [{ role: "user", content: "go" }] })
      ).result;

      expect(seen.fraud).toBe(0.37);
      expect(seen.sandbox?.get("primary")).toBeDefined();
      expect(seen.renderSlots).toEqual([]);
      await app.close();
    },
  );

  it("a tree guard's ctx.state is the handler state; the render ctx's is the reader", async () => {
    let renderState: unknown;
    let guardState: unknown;
    let written: unknown;
    const app = await createApp(
      (ctx: AgentContext) => {
        renderState = ctx.state;
        return [
          system("probe"),
          tool(ping),
          guardToolDispatch(async (_call, handlerCtx) => {
            guardState = handlerCtx.state;
            await handlerCtx.state!.set("pinged", true);
            written = handlerCtx.state!.get("pinged");
            return "proceed" as const;
          }),
        ];
      },
      { model: scriptedAdapter([{ toolCalls: [{ name: "ping" }] }, "done"]) },
    );
    const session = await app.createSession();
    await (
      await session.send({ messages: [{ role: "user", content: "go" }] })
    ).result;

    expect(typeof renderState).toBe("function");
    expect(guardState).toMatchObject({
      get: expect.any(Function),
      set: expect.any(Function),
      update: expect.any(Function),
      delete: expect.any(Function),
    });
    expect(written).toBe(true);
    expect(session.state.get("pinged")).toBe(true);
    await app.close();
  });

  it("types the slots on the handler ctx and not on the render ctx", () => {
    expectTypeOf<TreeHandlerCtx>().toHaveProperty("decisions");
    expectTypeOf<TreeHandlerCtx>().toHaveProperty("sandbox");
    expectTypeOf<AgentContext>().not.toHaveProperty("decisions");
    expectTypeOf<AgentContext>().not.toHaveProperty("sandbox");
  });
});
