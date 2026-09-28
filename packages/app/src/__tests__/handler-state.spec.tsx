import React from "react";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createTool, System } from "@agentick/compiler-react";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { ExecutionTarget } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { useSessionState } from "@agentick/state/react";

import { createApp } from "../react.js";

const target: ExecutionTarget = {
  kind: "language-model",
  provider: "mock",
  modelId: "mock-v1",
  capabilities: {
    supportsTools: true,
    supportsStreaming: true,
  },
};

const hi = [
  {
    role: "user" as const,
    content: "hi",
  },
];

const AddTodo = createTool({
  name: "add_todo",
  description: "Add a todo",
  inputSchema: z.object({
    title: z.string(),
  }),
  handler: async ({ title }, { ctx }) => {
    await ctx.state!.update<string[]>("todos", (todos = []) => [...todos, title]);
    return "added";
  },
});

function agentRecording(renders: string[][]) {
  return function Agent() {
    const [todos] = useSessionState<string[]>("todos", []);
    renders.push(todos);
    return (
      <>
        <System>Keep todos.</System>
        <AddTodo />
      </>
    );
  };
}

async function executorCalling(titles: readonly string[]) {
  const toolCalls = titles.map((title, i) => ({
    id: `tc-${i}`,
    name: "add_todo",
    input: {
      title,
    },
  }));
  const exec = new FakeLanguageModelExecutor(
    `handler-state-${Math.random()}`,
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      target,
      scripted: [
        {
          result: {
            specVersion: "2026-05-08",
            output: toolCalls.map((call) => blocks.toolUse(call.id, call.name, call.input)),
            stopReason: "tool_use",
            toolCalls,
          },
        },
        {
          result: {
            specVersion: "2026-05-08",
            output: [blocks.text("done")],
            stopReason: "end",
          },
        },
      ],
    },
  );
  await exec.ready;
  return exec;
}

async function runWith(titles: readonly string[], renders: string[][]) {
  const app = await createApp(React.createElement(agentRecording(renders)), {
    modelExecutor: await executorCalling(titles),
    target,
  });
  const session = await app.createSession();
  await (
    await session.send({
      messages: hi,
    })
  ).result;
  return {
    app,
    session,
  };
}

describe("handler ctx.state at the adopter's entry point", () => {
  it("a handler's ctx.state.update is visible to the next step's useSessionState", async () => {
    const renders: string[][] = [];
    const { app } = await runWith(["milk"], renders);
    expect(renders.at(-1)).toEqual(["milk"]);
    await app.closeApp();
  });

  it("two parallel tool calls updating one key both land", async () => {
    const renders: string[][] = [];
    const { app, session } = await runWith(["milk", "eggs"], renders);
    expect([...(session.state.get("todos") as string[])].sort()).toEqual(["eggs", "milk"]);
    await app.closeApp();
  });

  it("session.state reads what a handler wrote", async () => {
    const { app, session } = await runWith(["bread"], []);
    expect(session.state.get("todos")).toEqual(["bread"]);
    await app.closeApp();
  });
});
