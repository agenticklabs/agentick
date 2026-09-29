import "@agentick/timeline";
import "@agentick/timeline/client";

import { describe, expect, it } from "vitest";

import { createClient } from "@agentick/client-core";
import { fakeCompiler } from "@agentick/compiler/testing";
import { createGateway } from "@agentick/gateway";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { ClientTransport } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import type { DispatchHost } from "@agentick/transport";
import { waitFor } from "@agentick/utils/testing";

import { inProcessTransport } from "../index.js";
import { droppableInProcessTransport } from "../testing/index.js";

async function gatewayWithScriptedReply(reply: string) {
  const executor = new FakeLanguageModelExecutor(
    "preconnect-exec",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      scripted: [
        { result: { specVersion: "2026-05-08", output: [blocks.text(reply)], stopReason: "end" } },
      ],
    },
  );
  await executor.ready;
  const gateway = await createGateway();
  await gateway.listen();
  await gateway.createApp({
    appId: "preconnect-app",
    root: null,
    options: { modelExecutor: executor, compiler: fakeCompiler() },
  });
  return gateway;
}

describe.each([
  ["inProcessTransport", (gateway: DispatchHost) => inProcessTransport({ gateway })],
  [
    "droppableInProcessTransport",
    (gateway: DispatchHost) => droppableInProcessTransport({ gateway }),
  ],
] as const)("subscriptions opened before the first connect (%s)", (_, transportFor) => {
  it("activate on connect: the timeline receives the committed turn and status settles idle", async () => {
    const gateway = await gatewayWithScriptedReply("hello back");
    const transport: ClientTransport = transportFor(gateway);
    const client = await createClient({ transport });
    const app = client.app("preconnect-app");
    client.declarations.declare("session:open:s1", async () => {
      await app.createSession({ sessionId: "s1" });
    });
    const session = app.session("s1");
    const timeline = session.timeline;
    const status = session.status;

    await client.connect();
    await client.whenReady();
    await session.send({ messages: [{ role: "user", content: "hi" }] }).result;

    await waitFor(() => status.get() === "idle", { description: "status idle", timeoutMs: 3000 });
    await waitFor(() => timeline.list().length >= 2, {
      description: "the committed turn",
      timeoutMs: 3000,
    });
    const roles = timeline.list().flatMap((e) => (e.kind === "message" ? [e.message.role] : []));
    expect(roles).toEqual(["user", "assistant"]);

    await client.close();
    await gateway.close();
  });
});
