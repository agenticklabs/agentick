import { afterEach, describe, expect, expectTypeOf, it } from "vitest";

import { system } from "@agentick/compiler";
import { System } from "@agentick/compiler-react";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { SPEC_VERSION, type AppHarnessProtocol } from "@agentick/spec";

import { createGateway as createFunctionGateway } from "../index.js";
import { createGateway as createReactGateway } from "../react.js";

function fakeExecutor() {
  return new FakeLanguageModelExecutor(
    `exec-${Math.random().toString(36).slice(2)}`,
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      scripted: {
        result: {
          specVersion: SPEC_VERSION,
          output: [{ type: "text", text: "ok" }],
          stopReason: "end",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      },
    },
  );
}

async function firstCompiled(app: AppHarnessProtocol, executor: FakeLanguageModelExecutor) {
  const session = await app.createSession();
  const handle = await session.send({ messages: [{ role: "user", content: "hi" }] });
  await handle.result;
  return JSON.stringify(executor.seenRuns[0]?.compiled);
}

const Agent = () => <System>react root rendered</System>;

const gateways: { close(): Promise<void> }[] = [];
afterEach(async () => {
  while (gateways.length) await gateways.pop()!.close();
});

describe("gateway.createApp(root, options)", () => {
  it("the base gateway mounts a function root with no compiler option", async () => {
    const gateway = await createFunctionGateway();
    gateways.push(gateway);
    const executor = fakeExecutor();
    const app = await gateway.createApp(() => [system("function root rendered")], {
      appId: "fn",
      modelExecutor: executor,
    });
    expect(await firstCompiled(app, executor)).toContain("function root rendered");
  });

  it("the /react gateway mounts an element root with no compiler option", async () => {
    const gateway = await createReactGateway();
    gateways.push(gateway);
    const executor = fakeExecutor();
    const app = await gateway.createApp(<Agent />, {
      appId: "react",
      modelExecutor: executor,
    });
    expect(await firstCompiled(app, executor)).toContain("react root rendered");
  });

  it("the gateway's compiler types the root; the object form does not compile", () => {
    const build = async () => {
      const fnGateway = await createFunctionGateway();
      // @ts-expect-error — an element is not a function root
      await fnGateway.createApp(<Agent />, { appId: "a" });
      // @ts-expect-error — the root rides first, never inside the options
      await fnGateway.createApp({ appId: "b", root: () => [] });

      const reactGateway = await createReactGateway();
      // @ts-expect-error — a component, not an element
      await reactGateway.createApp(Agent, { appId: "c" });
      // @ts-expect-error — options are flat; there is no `options` bag
      await reactGateway.createApp(<Agent />, { appId: "d", options: {} });
    };
    expectTypeOf(build).toBeFunction();
  });
});
