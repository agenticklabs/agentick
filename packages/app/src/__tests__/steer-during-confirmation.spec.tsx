import React from "react";
import { describe, expect, it } from "vitest";

import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { Timeline } from "@agentick/timeline/react";
import type { ToolDeclaration } from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";

import { createApp } from "../react.js";

const deleteFile: ToolDeclaration = {
  id: "t.delete-file",
  name: "delete-file",
  description: "risky",
  inputSchema: jsonSchema({ type: "object" }),
  exposure: ["model"],
  handlerRef: "h.delete-file",
  annotations: { requiresConfirmation: true },
};

async function confirmThenReply() {
  const executor = new FakeLanguageModelExecutor(
    "steer-confirm-exec",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      scripted: [
        {
          result: {
            specVersion: "2026-05-08",
            output: [blocks.toolUse("tc-1", "delete-file", {})],
            stopReason: "tool_use",
            toolCalls: [{ id: "tc-1", name: "delete-file", input: {} }],
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        },
        {
          result: {
            specVersion: "2026-05-08",
            output: [blocks.text("done")],
            stopReason: "end",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        },
      ],
    },
  );
  await executor.ready;
  return executor;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

async function mkApp(hooks?: NonNullable<Parameters<typeof createApp>[1]>["hooks"]) {
  const executor = await confirmThenReply();
  const ran: string[] = [];
  const app = await createApp(React.createElement(Timeline), {
    modelExecutor: executor,
    target: executor.target,
    tools: [deleteFile],
    toolHandlers: new Map([
      [
        "h.delete-file",
        async () => {
          ran.push("delete-file");
          return [blocks.text("gone")];
        },
      ],
    ]),
    ...(hooks !== undefined ? { hooks } : {}),
  });
  const session = await app.createSession({ sessionId: "parked" });
  const first = await session.send({
    messages: [{ role: "user", content: [blocks.text("delete it")] }],
  });
  await waitFor(() => session.status === "input_required");
  return { app, session, executor, ran, first };
}

const steer = { messages: [{ role: "user" as const, content: [blocks.text("STEER: stop")] }] };

describe("a steer while a tool confirmation is pending (Q3)", () => {
  it("a steer declines the parked confirmation and reaches the next tick", async () => {
    const { app, session, executor, ran, first } = await mkApp();

    const joined = await session.send(steer);
    await first.result;

    expect(joined.executionId).toBe(first.executionId);
    expect(ran).toEqual([]);
    expect(executor.seenRuns).toHaveLength(2);
    const nextRequest = JSON.stringify(executor.seenRuns[1]!.compiled);
    expect(nextRequest).toContain("STEER: stop");
    expect(nextRequest).toContain("superseded by a new message");
    await app.closeApp();
  });

  it("a tool:confirm hook that clears declineOnSteer keeps the ask parked", async () => {
    const { app, session, executor } = await mkApp({
      onToolConfirm: (confirm, next) => next({ ...confirm, declineOnSteer: false }),
    });

    await session.send(steer);
    await settle();

    expect(executor.seenRuns).toHaveLength(1);
    expect(session.status).toBe("input_required");
    await app.closeApp();
  });
});
