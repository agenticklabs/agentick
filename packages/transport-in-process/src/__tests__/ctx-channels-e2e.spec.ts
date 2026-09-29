import { describe, expect, it } from "vitest";

import { createClient } from "@agentick/client-core";
import { fakeCompiler } from "@agentick/compiler/testing";
import { createGateway } from "@agentick/gateway";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import "@agentick/session";
import {
  jsonSchema,
  type ChannelEventMeta,
  type ContentBlock,
  type ToolHandler,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";

import { inProcessTransport } from "../index.js";

interface Notice {
  readonly message: string;
}

const caller: { opId?: string; executionId?: string } = {};

const notify: ToolHandler = async (_input, { ctx }) => {
  caller.opId = ctx.opId;
  caller.executionId = ctx.executionId;
  await ctx.channels!.publish("notice", { message: "working" } satisfies Notice);
  return [blocks.text("shown")];
};

async function makeStack() {
  const journal = new MemoryJournal();
  const bus = new LocalEventBus();
  const inbox = new LocalInbox();
  const executor = new FakeLanguageModelExecutor("emit-exec", journal, bus, inbox, {
    scripted: [
      {
        result: {
          specVersion: "2026-05-08",
          output: [blocks.toolUse("tc-1", "notify", {}) as ContentBlock],
          stopReason: "tool_use",
          toolCalls: [{ id: "tc-1", name: "notify", input: {} }],
        },
      },
      {
        result: {
          specVersion: "2026-05-08",
          output: [blocks.text("done") satisfies ContentBlock],
          stopReason: "end",
        },
      },
    ],
  });
  await executor.ready;

  const gateway = await createGateway();
  await gateway.listen();
  const app = await gateway.createApp(null, {
    appId: "emit-app",
    modelExecutor: executor,
    compiler: fakeCompiler(),
    inheritedTools: [
      {
        declaration: {
          id: "notify",
          name: "notify",
          description: "Notify the user",
          inputSchema: jsonSchema({ type: "object", properties: {} }),
          exposure: ["model"],
        },
        handlerRef: "handlers/notify",
        binding: { scope: "runtime" },
      },
    ],
    toolHandlers: new Map([["handlers/notify", notify]]),
  });
  const session = await app.createSession({ sessionId: "emit-session" });

  const client = await createClient({ transport: inProcessTransport({ gateway }) });
  await client.connect();
  return {
    client,
    session,
    cleanup: async () => (await client.close(), await gateway.close()),
  };
}

describe("channels over the wire", () => {
  it("a tool handler's publish reaches a client subscriber as the dispatch", async () => {
    const { client, session, cleanup } = await makeStack();
    const received: { payload: unknown; meta: ChannelEventMeta }[] = [];
    client
      .session(session.id)
      .channels.subscribe("notice", (payload, meta) => received.push({ payload, meta }));
    await new Promise((r) => setTimeout(r, 30));

    await (
      await client.session(session.id).send({ messages: [{ role: "user", content: "go" }] })
    ).result;

    await waitFor(() => received.length === 1);
    expect(received[0]!.payload).toEqual({ message: "working" });
    expect(caller.opId).toBeDefined();
    expect(caller.executionId).toBeDefined();
    expect(received[0]!.meta).toMatchObject({
      parentOpId: caller.opId,
      executionId: caller.executionId,
    });
    await cleanup();
  });

  it("a client publish reaches a host subscriber and stops at unsubscribe", async () => {
    const { client, session, cleanup } = await makeStack();
    const onHost: unknown[] = [];
    const onClient: unknown[] = [];
    session.channels.subscribe("board", (payload) => onHost.push(payload));
    const channels = client.session(session.id).channels;
    const off = channels.subscribe("board", (payload) => onClient.push(payload));
    await new Promise((r) => setTimeout(r, 30));

    await channels.publish("board", { n: 1 });
    await waitFor(() => onHost.length === 1 && onClient.length === 1);
    off();
    await channels.publish("board", { n: 2 });
    await waitFor(() => onHost.length === 2);

    expect(onHost).toEqual([{ n: 1 }, { n: 2 }]);
    expect(onClient).toEqual([{ n: 1 }]);
    await cleanup();
  });
});
