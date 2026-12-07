/**
 * `wake: false` on an inbound: the messages land in the session's timeline and
 * no turn runs — over the REAL gateway + app + session.
 */

import React from "react";
import { afterEach, describe, expect, it } from "vitest";

import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { reactCompiler } from "@agentick/compiler-react";
import "@agentick/timeline";
import { defineConnector } from "@agentick/connector";
import { connectorProbe } from "@agentick/connector/testing";
import type {
  ConnectorContext,
  ConnectorSpec,
  InboundMessage,
  ProtocolEvent,
} from "@agentick/spec";
import { SPEC_VERSION } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";

import { createGateway, type GatewayHarness } from "../index.js";

function Agent() {
  return React.createElement("message" as never, { role: "user" }, "ping");
}

const gateways: GatewayHarness[] = [];

afterEach(async () => {
  while (gateways.length) await gateways.pop()!.close();
});

async function buildStack(spec: Partial<ConnectorSpec> = {}) {
  const probe = connectorProbe();
  let ctx: ConnectorContext | undefined;
  const gateway = await createGateway({
    connectors: [
      defineConnector({
        name: "test",
        ...probe.spec,
        start(context) {
          ctx = context;
          return probe.spec.start(context);
        },
        ...spec,
      }),
    ],
  });
  gateways.push(gateway);
  await gateway.listen();
  const app = await gateway.createApp(React.createElement(Agent), {
    modelExecutor: new FakeLanguageModelExecutor(
      "wake-exec",
      new MemoryJournal(),
      new LocalEventBus(),
      new LocalInbox(),
      {
        scripted: {
          result: {
            specVersion: SPEC_VERSION,
            output: [blocks.text("reply")],
            stopReason: "end",
          },
        },
      },
    ),
    compiler: reactCompiler(),
  });
  const executions: ProtocolEvent[] = [];
  const sub = (
    gateway as unknown as { events: (f: object) => AsyncIterable<ProtocolEvent> }
  ).events({
    surface: "loop",
    name: { exact: "loop:command:run-execution" },
  });
  void (async () => {
    for await (const e of sub) executions.push(e);
  })();
  const inbound = async (message: InboundMessage) => {
    const writer = ctx!.writable().getWriter();
    try {
      await writer.write(message);
    } finally {
      writer.releaseLock();
    }
  };
  return { app, probe, executions, inbound };
}

function userEntries(app: Awaited<ReturnType<typeof buildStack>>["app"], sessionId: string) {
  return (app.getSession(sessionId)?.timeline.read().entries ?? []).filter(
    (e) => e.kind === "message" && e.message.role === "user",
  );
}

describe("connector — wake: false", () => {
  it("appends the message with its source and visibility, runs no execution, delivers nothing", async () => {
    const { app, probe, executions, inbound } = await buildStack();
    await app.createSession({ sessionId: "quiet-1" });

    await inbound({
      sessionId: "quiet-1",
      wake: false,
      source: { relay: { fromSessionId: "elsewhere", fromActor: "staff-1" } },
      messages: [{ role: "user", content: "fyi", visibility: "internal" }],
    });

    expect(userEntries(app, "quiet-1")).toEqual([
      expect.objectContaining({
        visibility: "internal",
        message: expect.objectContaining({
          content: [blocks.text("fyi")],
          metadata: {
            source: {
              relay: { fromSessionId: "elsewhere", fromActor: "staff-1" },
              connector: { name: "test" },
            },
          },
        }),
      }),
    ]);
    expect(executions.filter((e) => e.scope?.sessionId === "quiet-1")).toEqual([]);

    await inbound({ sessionId: "quiet-1", messages: "now answer" });
    await waitFor(() => (probe.delivered.length > 0 ? true : undefined), {
      description: "the waking inbound runs a turn and delivers",
      timeoutMs: 3000,
    });
    expect(probe.delivered).toHaveLength(1);
    expect(executions.some((e) => e.scope?.sessionId === "quiet-1")).toBe(true);
  });

  it("opens an unopened session through the session init, then appends", async () => {
    const { app, executions, inbound } = await buildStack();

    await inbound({
      sessionId: "fyi-new",
      wake: false,
      session: { title: "Notices" },
      messages: "system notice",
    });

    expect((await app.getSessionRecord("fyi-new"))?.title).toBe("Notices");
    expect(userEntries(app, "fyi-new")).toHaveLength(1);
    expect(executions).toEqual([]);
  });

  it("rejects at inbound in ephemeral mode, which holds no session to append to", async () => {
    const { inbound } = await buildStack({ ephemeral: true });

    await expect(inbound({ messages: "fyi", wake: false })).rejects.toThrow(
      'connector "test": wake: false has no session to append to in ephemeral mode',
    );
  });
});
