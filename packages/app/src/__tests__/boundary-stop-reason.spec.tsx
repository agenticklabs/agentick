import React from "react";
import { describe, expect, it } from "vitest";

import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { TimelineEntry, TurnBoundaryEntry } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import { createApp } from "../react.js";

function EchoAgent() {
  return React.createElement("tool" as never, {
    id: "t.echo",
    name: "echo",
    description: "Echo",
    inputSchema: { type: "object", properties: {} },
    exposure: ["model"],
    handlerRef: "handlers/echo",
  });
}

function toolLoopExecutor(): FakeLanguageModelExecutor {
  return new FakeLanguageModelExecutor(
    "stop-reason-exec",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      scripted: {
        result: {
          specVersion: "2026-05-08",
          output: [blocks.toolUse("tc-1", "echo", {})],
          stopReason: "tool_use",
          toolCalls: [{ id: "tc-1", name: "echo", input: {} }],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      },
    },
  );
}

const boundaries = (entries: readonly TimelineEntry[]) =>
  entries.filter((e): e is TurnBoundaryEntry => e.kind === "boundary");

describe("the turn boundary records the loop's stop reason (S3)", () => {
  it("a run capped by maxTicks records stopReason on its boundary", async () => {
    const executor = toolLoopExecutor();
    await executor.ready;
    const app = await createApp(React.createElement(EchoAgent), {
      modelExecutor: executor,
      target: executor.target,
      toolHandlers: new Map([["handlers/echo", async () => [blocks.text("echoed")]]]),
    });
    const session = await app.createSession({ sessionId: "capped" });

    const handle = await session.send({
      messages: [{ role: "user", content: [blocks.text("go")] }],
      maxTicks: 1,
    });
    const result = await handle.result;

    expect(result.stopReason).toBe("max_ticks");
    const [boundary] = boundaries(session.timeline.read().entries);
    expect(boundary?.boundary).toMatchObject({
      executionId: handle.executionId,
      outcome: "succeeded",
      stopReason: "max_ticks",
    });
    await app.closeApp();
  });
});
