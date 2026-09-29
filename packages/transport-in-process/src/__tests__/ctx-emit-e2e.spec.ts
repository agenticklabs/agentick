import { describe, expect, it } from "vitest";

import { channelStream, createClient } from "@agentick/client-core";
import { fakeCompiler } from "@agentick/compiler/testing";
import { createGateway } from "@agentick/gateway";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import "@agentick/session";
import { jsonSchema, type ContentBlock, type ToolHandler } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";

import { inProcessTransport } from "../index.js";

interface Notice {
  readonly message: string;
}

const notify: ToolHandler = async (_input, { ctx }) => {
  await ctx.emit!("notice", { message: "working" } satisfies Notice);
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

describe("ctx.emit over the wire", () => {
  it("a tool handler's emit reaches a client subscribed to the channel", async () => {
    const { client, session, cleanup } = await makeStack();
    const stream = channelStream<Notice>(client, { kind: "session", id: session.id }, "notice");
    const received: Notice[] = [];
    stream.onChange((frame) => received.push(frame));
    await stream.opened;

    await (
      await client.session(session.id).send({ messages: [{ role: "user", content: "go" }] })
    ).result;

    await waitFor(() => received.length === 1);
    expect(received).toEqual([{ message: "working" }]);
    stream.close();
    await cleanup();
  });
});
