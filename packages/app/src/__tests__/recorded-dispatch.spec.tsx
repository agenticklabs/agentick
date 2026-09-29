import React from "react";
import { describe, expect, it } from "vitest";

import { scriptedAdapter } from "@agentick/model/testing";
import { Timeline } from "@agentick/timeline/react";
import type { MessageTimelineEntry, ToolDeclaration } from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import { createApp } from "../react.js";

const lookup: ToolDeclaration = {
  id: "t.lookup",
  name: "lookup",
  description: "Look a job up",
  inputSchema: jsonSchema({ type: "object" }),
  exposure: ["dispatch"],
  handlerRef: "h.lookup",
};

async function mkApp() {
  const model = scriptedAdapter("ok");
  const app = await createApp(React.createElement(Timeline), {
    model,
    tools: [lookup],
    toolHandlers: new Map([["h.lookup", async () => [blocks.text("JOB-113 is active")]]]),
  });
  return { app, model };
}

const eventEntries = (entries: readonly unknown[]) =>
  (entries as readonly MessageTimelineEntry[]).filter((e) => e.message?.role === "event");

describe("a recorded dispatch (Q2)", () => {
  it("record: true appends an event entry whose user_action carries the result, and the next turn sees it", async () => {
    const { app, model } = await mkApp();
    const session = await app.createSession({ sessionId: "recorded" });

    const content = await session.tools.dispatch("lookup", { job: 113 }, { record: true });

    expect(content).toEqual([blocks.text("JOB-113 is active")]);
    const [event] = eventEntries(session.timeline.read().entries);
    expect(event?.message.content).toEqual([
      {
        type: "user_action",
        action: "dispatch",
        target: "lookup",
        details: { input: { job: 113 }, content: [blocks.text("JOB-113 is active")] },
      },
    ]);

    await (
      await session.send({ messages: [{ role: "user", content: "and?" }] })
    ).result;
    expect(JSON.stringify(model.requests().at(-1))).toContain("JOB-113 is active");
    await app.closeApp();
  });

  it("a dispatch without record leaves the timeline untouched", async () => {
    const { app } = await mkApp();
    const session = await app.createSession({ sessionId: "unrecorded" });

    await session.tools.dispatch("lookup", { job: 113 });

    expect(session.timeline.read().entries).toEqual([]);
    await app.closeApp();
  });
});
