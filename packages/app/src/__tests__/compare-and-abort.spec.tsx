import React from "react";
import { describe, expect, it } from "vitest";

import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import * as blocks from "@agentick/spec/blocks";

import { createApp } from "../react.js";

function GateAgent() {
  return React.createElement("tool" as never, {
    id: "t.gate",
    name: "gate",
    description: "Blocks until released",
    inputSchema: { type: "object", properties: {} },
    exposure: ["model"],
    handlerRef: "handlers/gate",
  });
}

async function heldRun() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const executor = new FakeLanguageModelExecutor(
    "compare-abort-exec",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      scripted: [
        {
          result: {
            specVersion: "2026-05-08",
            output: [blocks.toolUse("tc-1", "gate", {})],
            stopReason: "tool_use",
            toolCalls: [{ id: "tc-1", name: "gate", input: {} }],
          },
        },
        { result: { specVersion: "2026-05-08", output: [blocks.text("done")], stopReason: "end" } },
      ],
    },
  );
  await executor.ready;
  const app = await createApp(React.createElement(GateAgent), {
    modelExecutor: executor,
    target: executor.target,
    toolHandlers: new Map([
      [
        "handlers/gate",
        async () => {
          entered();
          await held;
          return [blocks.text("released")];
        },
      ],
    ]),
  });
  const session = await app.createSession({ sessionId: "held" });
  const handle = await session.send({ messages: [{ role: "user", content: "hi" }] });
  await started;
  return { app, session, handle, release };
}

describe("abort by execution id (compare-and-abort)", () => {
  it("an abort naming another execution changes nothing", async () => {
    const { app, session, handle, release } = await heldRun();

    await session.abort("stale tab", { executionId: "exec:someone-else" });
    release();

    expect((await handle.result).stopReason).toBe("end");
    await app.closeApp();
  });

  it("an abort naming the current execution stops it", async () => {
    const { app, session, handle, release } = await heldRun();

    await session.abort("stopped", { executionId: handle.executionId });
    release();

    expect((await handle.result).stopReason).toBe("aborted");
    await app.closeApp();
  });
});
