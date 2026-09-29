import { describe, expect, it } from "vitest";
import {
  createApp,
  guardToolDispatch,
  knobs,
  system,
  timeline,
  tool,
  type AgentFn,
} from "agentick";
import { createApp as createReactApp } from "agentick/react";

import {
  functionObserver,
  observedTools,
  toolCallingModel,
  type Observed,
} from "./parity/observers.js";
import { jsxObserver } from "./parity/observers-jsx.js";
import { reactObserver } from "./parity/observers-react.js";

type Build = (model: ReturnType<typeof toolCallingModel>) => Promise<{
  createSession(): Promise<{
    send(input: object): Promise<{ readonly result: Promise<unknown> }>;
    knobs?: unknown;
  }>;
  close(): Promise<void>;
}>;

async function sendOnce(build: Build) {
  const model = toolCallingModel();
  const app = await build(model);
  const session = await app.createSession();
  await (
    await session.send({ messages: [{ role: "user", content: "Go" }] })
  ).result;
  await app.close();
  return { modelCalls: model.calls() };
}

describe("declared observers and interceptors in three forms", () => {
  it("React, agentick JSX and function roots observe the same events, veto the same call and stop at the same tick", async () => {
    const forms = {
      fn: { log: [], deletes: 0 } as Observed,
      jsx: { log: [], deletes: 0 } as Observed,
      react: { log: [], deletes: 0 } as Observed,
    };
    const runs = {
      fn: await sendOnce((model) => createApp(functionObserver(forms.fn), { model }) as never),
      jsx: await sendOnce((model) => createApp(jsxObserver(forms.jsx), { model }) as never),
      react: await sendOnce(
        (model) => createReactApp(reactObserver(forms.react), { model }) as never,
      ),
    };

    expect(forms.fn.log).toEqual([
      "tick-start",
      "tool-end:delete_account:vetoed",
      "tool-end:submit:succeeded",
      "tick-end",
    ]);
    expect(forms.jsx.log).toEqual(forms.fn.log);
    expect(forms.react.log).toEqual(forms.fn.log);
    for (const form of Object.values(forms)) expect(form.deletes).toBe(0);
    for (const run of Object.values(runs)) expect(run.modelCalls).toBe(1);
  });

  it("an app guard's veto ends the call vetoed for tree observers in every compiler", async () => {
    const forms = {
      fn: { log: [], deletes: 0 } as Observed,
      jsx: { log: [], deletes: 0 } as Observed,
      react: { log: [], deletes: 0 } as Observed,
    };
    const guards = {
      toolDispatch: (call: { readonly name: string }) =>
        call.name === "submit" ? { kind: "veto" as const } : { kind: "proceed" as const },
    };
    await sendOnce((model) => createApp(functionObserver(forms.fn), { model, guards }) as never);
    await sendOnce((model) => createApp(jsxObserver(forms.jsx), { model, guards }) as never);
    await sendOnce(
      (model) => createReactApp(reactObserver(forms.react), { model, guards }) as never,
    );

    for (const form of Object.values(forms)) {
      expect(form.log).toContain("tool-end:submit:vetoed");
      expect(form.log).toContain("tool-end:delete_account:vetoed");
      expect(form.log.filter((entry) => entry.includes(":failed"))).toEqual([]);
    }
  });

  it("a guard declared from render state vetoes, then admits once the state changes", async () => {
    const observed: Observed = { log: [], deletes: 0 };
    const { deleteAccount } = observedTools(observed);
    const root: AgentFn = (ctx) => {
      const confirmed = ctx.knob("confirmed", false, { description: "The user confirmed" });
      return [
        system("Delete the account when asked."),
        timeline(),
        tool(deleteAccount),
        guardToolDispatch((call) =>
          call.name === "delete_account" && !confirmed
            ? { kind: "veto", reason: "confirm first" }
            : "proceed",
        ),
        knobs(),
      ];
    };
    const app = await createApp(root, {
      model: toolCallingModel({
        tools: ["delete_account"],
        everyTurn: true,
      }),
    });
    const session = await app.createSession();
    const send = async () =>
      (await session.send({ messages: [{ role: "user", content: "Delete it" }] })).result;

    await send();
    expect(observed.deletes).toBe(0);
    await session.knobs.set({
      id: "confirmed",
      value: true,
    });
    await send();
    expect(observed.deletes).toBe(1);
    await app.close();
  });

  it("ctx.loop.stopAfterTick from render stops the run after the tick", async () => {
    const observed: Observed = { log: [], deletes: 0 };
    const { submit } = observedTools(observed);
    const model = toolCallingModel();
    const app = await createApp(
      (ctx) => {
        ctx.loop.stopAfterTick("one tick");
        return [system("Call submit."), timeline(), tool(submit)];
      },
      { model },
    );
    const session = await app.createSession();
    await (
      await session.send({ messages: [{ role: "user", content: "Go" }] })
    ).result;
    await app.close();

    expect(model.calls()).toBe(1);
  });
});
