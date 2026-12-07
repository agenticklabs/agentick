/**
 * `sessionRelay` — one session's agent messages another through the connectors
 * harness, over the REAL gateway + app + two sessions with scripted models.
 */

import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { reactCompiler } from "@agentick/compiler-react";
import "@agentick/timeline";
import { sessionRelay, type RelayRequest, type RelayVerdict } from "@agentick/connector";
import {
  SPEC_VERSION,
  type ExecutionTarget,
  type LanguageModelExecutionResult,
  type RegisteredModel,
  type SessionHarnessProtocol,
  type ToolDispatchPolicy,
  type ToolHandlerCtx,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";

import { createGateway, type GatewayHarness } from "../index.js";

const TARGET: ExecutionTarget = {
  kind: "language-model",
  provider: "mock",
  modelId: "mock-v1",
  capabilities: { supportsTools: true, supportsStreaming: true },
};

function Agent() {
  return React.createElement("message" as never, { role: "user" }, "ping");
}

const gateways: GatewayHarness[] = [];

afterEach(async () => {
  while (gateways.length) await gateways.pop()!.close();
});

function answer(text: string): LanguageModelExecutionResult {
  return {
    specVersion: SPEC_VERSION,
    output: [blocks.text(text)],
    stopReason: "end",
  };
}

function relayCall(input: {
  readonly sessionId: string;
  readonly message: string;
  readonly wake?: boolean;
}): LanguageModelExecutionResult {
  const id = `tc-${Math.random().toString(36).slice(2)}`;
  return {
    specVersion: SPEC_VERSION,
    output: [blocks.toolUse(id, "send_message_to_session", input)],
    stopReason: "tool_use",
    toolCalls: [
      {
        id,
        name: "send_message_to_session",
        input,
      },
    ],
  };
}

async function scripted(...runs: LanguageModelExecutionResult[]): Promise<RegisteredModel> {
  const exec = new FakeLanguageModelExecutor(
    `relay-exec-${Math.random().toString(36).slice(2)}`,
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      target: TARGET,
      scripted: runs.map((result) => ({ result })),
    },
  );
  await exec.ready;
  return { modelExecutor: exec, target: TARGET };
}

async function buildStack(
  authorize: (req: RelayRequest) => RelayVerdict | Promise<RelayVerdict>,
  dispatchPolicy?: ToolDispatchPolicy,
) {
  const relay = sessionRelay({ authorize });
  const gateway = await createGateway({ connectors: [relay] });
  gateways.push(gateway);
  await gateway.listen();
  const app = await gateway.createApp(React.createElement(Agent), {
    compiler: reactCompiler(),
    tools: [relay.tool],
    ...(dispatchPolicy !== undefined ? { toolExecutor: { dispatchPolicy } } : {}),
  });
  const actors: { sessionId?: string; actor?: string }[] = [];
  gateway.use(async (input, next, ctx) => {
    if (ctx.opId?.startsWith("loop:execution:")) {
      actors.push({ sessionId: ctx.sessionId, actor: ctx.actor });
    }
    return next(input);
  });
  return { app, actors };
}

function messages(session: SessionHarnessProtocol | undefined, role: string) {
  return (session?.timeline.read().entries ?? []).flatMap((e) =>
    e.kind === "message" && e.message.role === role ? [e] : [],
  );
}

function relayed(session: SessionHarnessProtocol | undefined) {
  return messages(session, "user").filter(
    (e) => (e.message.metadata?.source as { relay?: unknown } | undefined)?.relay !== undefined,
  );
}

const proceed: RelayVerdict = { kind: "proceed" };
const GO = [{ role: "user" as const, content: "go" }];

describe("sessionRelay", () => {
  it("an authorize that vetoes leaves the target unchanged and returns an isError result carrying the reason", async () => {
    const { app } = await buildStack(() => ({
      kind: "veto",
      reason: "no path between these sessions",
    }));
    const target = await app.createSession({ sessionId: "b", model: await scripted(answer("b")) });
    const sender = await app.createSession({
      sessionId: "a",
      model: await scripted(relayCall({ sessionId: "b", message: "hi" }), answer("ok")),
    });

    await (
      await sender.send({ messages: GO })
    ).result;

    expect(target.timeline.read().entries).toEqual([]);
    expect(messages(sender, "tool")[0]?.message.content).toEqual([
      expect.objectContaining({
        type: "tool_result",
        isError: true,
        content: [
          expect.objectContaining({
            text: expect.stringContaining("no path between these sessions"),
          }),
        ],
      }),
    ]);
  });

  it("proceed with wake: true runs one target execution acting as the sender, carrying source.relay and the verdict's visibility", async () => {
    const { app, actors } = await buildStack(() => ({ kind: "proceed", visibility: "internal" }));
    const target = await app.createSession({
      sessionId: "b",
      principal: "owner-b",
      model: await scripted(answer("b heard")),
    });
    const sender = await app.createSession({
      sessionId: "a",
      principal: "owner-a",
      model: await scripted(relayCall({ sessionId: "b", message: "hello b" }), answer("sent")),
    });

    await (
      await sender.send({ messages: GO })
    ).result;
    await waitFor(() => (messages(target, "assistant").length > 0 ? true : undefined), {
      description: "the target answered",
      timeoutMs: 3000,
    });

    expect(relayed(target)).toEqual([
      expect.objectContaining({
        visibility: "internal",
        message: expect.objectContaining({
          content: [blocks.text("hello b")],
          metadata: expect.objectContaining({
            source: {
              relay: { fromSessionId: "a", fromActor: "owner-a" },
              connector: { name: "relay" },
            },
          }),
        }),
      }),
    ]);
    expect(actors.filter((a) => a.sessionId === "b")).toEqual([
      { sessionId: "b", actor: "owner-a" },
    ]);
  });

  it("proceed with wake: false appends the message and runs no target execution", async () => {
    const { app, actors } = await buildStack(() => proceed);
    const target = await app.createSession({ sessionId: "b", model: await scripted(answer("b")) });
    const sender = await app.createSession({
      sessionId: "a",
      model: await scripted(
        relayCall({ sessionId: "b", message: "fyi", wake: false }),
        answer("ok"),
      ),
    });

    await (
      await sender.send({ messages: GO })
    ).result;

    expect(relayed(target)).toHaveLength(1);
    expect(messages(target, "assistant")).toEqual([]);
    expect(actors.filter((a) => a.sessionId === "b")).toEqual([]);
  });

  it("vetoes a self-send without calling authorize", async () => {
    const authorize = vi.fn(() => proceed);
    const { app } = await buildStack(authorize);
    const sender = await app.createSession({
      sessionId: "a",
      model: await scripted(relayCall({ sessionId: "a", message: "me" }), answer("ok")),
    });

    await (
      await sender.send({ messages: GO })
    ).result;

    expect(authorize).not.toHaveBeenCalled();
    expect(relayed(sender)).toEqual([]);
    expect(messages(sender, "tool")[0]?.message.content).toEqual([
      expect.objectContaining({ isError: true }),
    ]);
  });

  it("hands authorize the sending turn's actor when that turn was started with an identity", async () => {
    const authorize = vi.fn((_req: RelayRequest) => proceed);
    const { app } = await buildStack(authorize, ({ declaration }) =>
      declaration.name === "send_message_to_session" ? proceed : { kind: "veto" },
    );
    await app.createSession({ sessionId: "b", model: await scripted(answer("b")) });
    const sender = await app.createSession({
      sessionId: "a",
      principal: "customer-1",
      model: await scripted(
        relayCall({ sessionId: "b", message: "staff reply", wake: false }),
        answer("ok"),
      ),
    });

    await (
      await sender.send({ messages: GO, identity: { principal: "staff-7" } })
    ).result;

    expect(authorize).toHaveBeenCalledWith({
      from: {
        sessionId: "a",
        principal: "customer-1",
        actor: "staff-7",
      },
      to: "b",
      message: "staff reply",
      wake: false,
    });
  });

  it("delivers a reply sent back with the same tool to the original session", async () => {
    const { app } = await buildStack(() => proceed);
    const target = await app.createSession({
      sessionId: "b",
      model: await scripted(relayCall({ sessionId: "a", message: "pong" }), answer("replied")),
    });
    const sender = await app.createSession({
      sessionId: "a",
      model: await scripted(
        relayCall({ sessionId: "b", message: "ping" }),
        answer("sent"),
        answer("got it"),
      ),
    });

    await (
      await sender.send({ messages: GO })
    ).result;
    await waitFor(() => (relayed(sender).length > 0 ? true : undefined), {
      description: "the reply reached the original session",
      timeoutMs: 3000,
    });

    expect(relayed(target)[0]?.message.metadata?.source).toEqual({
      relay: { fromSessionId: "a" },
      connector: { name: "relay" },
    });
    expect(relayed(sender)[0]?.message).toMatchObject({
      content: [blocks.text("pong")],
      metadata: { source: { relay: { fromSessionId: "b" } } },
    });
  });

  it("throws at construction without authorize", () => {
    expect(() => sessionRelay({} as Parameters<typeof sessionRelay>[0])).toThrow(
      "sessionRelay: authorize is required",
    );
  });

  it("throws when the tool runs before the gateway started the relay", async () => {
    const relay = sessionRelay({ authorize: () => proceed });

    await expect(
      relay.tool.handler!(
        { sessionId: "b", message: "early" },
        { ctx: { sessionId: "a" } as ToolHandlerCtx, use: {} },
      ),
    ).rejects.toThrow('relay "relay" is not started');
  });
});
