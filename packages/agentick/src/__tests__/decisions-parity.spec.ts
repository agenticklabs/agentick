import { describe, expect, it } from "vitest";
import { createApp } from "agentick";
import { createApp as createReactApp } from "agentick/react";

import {
  fraudModel,
  functionCheckedRefunds,
  functionGuardedRefunds,
  refundingModel,
} from "./parity/decisions.js";
import { jsxCheckedRefunds, jsxGuardedRefunds } from "./parity/decisions-jsx.js";
import { reactCheckedRefunds, reactGuardedRefunds } from "./parity/decisions-react.js";

type Build = (options: {
  readonly model: ReturnType<typeof refundingModel>;
  readonly decisions: ReturnType<typeof fraudModel>;
}) => Promise<{
  createSession(): Promise<{
    send(input: object): Promise<{ readonly result: Promise<unknown> }>;
  }>;
  close(): Promise<void>;
}>;

async function refund(build: Build, amount: number) {
  const model = refundingModel(amount);
  const decisions = fraudModel();
  const app = await build({ model, decisions });
  const session = await app.createSession();
  await (
    await session.send({ messages: [{ role: "user", content: "Refund order A-1042" }] })
  ).result;
  await app.close();
  return {
    asked: decisions.requests().map((request) => request.state),
    modelSaw: JSON.stringify(model.requests()[1]?.messages),
  };
}

describe("ctx.decisions in a tool handler, in three forms", () => {
  const forms: readonly (readonly [string, Build])[] = [
    ["function", (options) => createApp(functionCheckedRefunds, options) as never],
    ["agentick JSX", (options) => createApp(jsxCheckedRefunds, options) as never],
    ["React", (options) => createReactApp(reactCheckedRefunds, options) as never],
  ];

  it.each(forms)("%s: a calibrated answer holds a risky refund", async (_form, build) => {
    const { asked, modelSaw } = await refund(build, 4800);

    expect(asked).toEqual([{ orderId: "A-1042", amount: 4800 }]);
    expect(modelSaw).toContain("Held for review: P(fraud) = 0.94.");
  });

  it.each(forms)("%s: a low-risk refund goes through", async (_form, build) => {
    const { modelSaw } = await refund(build, 40);

    expect(modelSaw).toContain("Refunded $40 on A-1042.");
  });
});

describe("ctx.decisions in a tree guard, in three forms", () => {
  const forms: readonly (readonly [string, Build])[] = [
    ["function", (options) => createApp(functionGuardedRefunds, options) as never],
    ["agentick JSX", (options) => createApp(jsxGuardedRefunds, options) as never],
    ["React", (options) => createReactApp(reactGuardedRefunds, options) as never],
  ];

  it.each(forms)(
    "%s: the guard vetoes a risky refund and the model reads why",
    async (_form, build) => {
      const { asked, modelSaw } = await refund(build, 4800);

      expect(asked).toEqual(['{"orderId":"A-1042","amount":4800}']);
      expect(modelSaw).toContain("P(fraud) = 0.94; route to a human.");
      expect(modelSaw).not.toContain("Refunded");
    },
  );

  it.each(forms)("%s: the guard admits a low-risk refund", async (_form, build) => {
    const { modelSaw } = await refund(build, 40);

    expect(modelSaw).toContain("Refunded $40 on A-1042.");
  });
});
