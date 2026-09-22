/**
 * `ctx.delegation` (ADR 66) — a tool handler spawns a worker with a fresh
 * context or forks one that inherits the conversation; the tool returns only
 * the child's answer; the child is internal and origin-stamped; a named agent
 * resolves through `createApp({ agents })` and an unknown name fails loudly.
 */

import React from "react";
import { describe, expect, it } from "vitest";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { SPEC_VERSION, type SessionRecord } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import {
  createDelegation,
  delegationHandlers,
  delegationTools,
  UnknownDelegationAgentError,
} from "@agentick/session";

import { createApp } from "../react.js";

const Agent = () => React.createElement("message", { role: "user" }, "parent says hello");
const Extractor = () => React.createElement("message", { role: "user" }, "extractor root");

async function mkExecutor(answers: readonly string[]) {
  const exec = new FakeLanguageModelExecutor(
    "deleg-exec",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      scripted: answers.map((text) => ({
        result: {
          specVersion: SPEC_VERSION,
          output: [blocks.text(text)],
          stopReason: "end" as const,
        },
      })),
    },
  );
  await exec.ready;
  return exec;
}

async function mkApp(answers: readonly string[]) {
  return createApp(React.createElement(Agent), {
    modelExecutor: await mkExecutor(answers),
    tools: delegationTools,
    toolHandlers: delegationHandlers,
    agents: { extractor: React.createElement(Extractor) },
  });
}

describe("ctx.delegation", () => {
  it("spawn: the tool returns the worker's answer; the child is internal, origin-stamped, a child of the parent, and carries the adopter's bag", async () => {
    const app = await mkApp(["worker answer"]);
    const parent = await app.createSession({
      metadata: { principal: { tenantId: 42, userId: 7 } },
    });
    const content = await parent.tools.dispatch("spawn", {
      task: "count the beans",
      title: "beans",
    });
    expect(content).toEqual([blocks.text("worker answer")]);

    const records = await app.listSessions({ internal: true });
    expect(records).toHaveLength(1);
    const child = records[0] as SessionRecord;
    expect(child.from?.sessionId).toBe(parent.id);
    expect(child.from?.inherited).toBe(false);
    expect(child.originCallId).toBeTruthy();
    expect(child.metadata).toMatchObject({
      title: "beans",
      principal: { tenantId: 42, userId: 7 },
    });
    await app.closeApp();
  });

  it("fork: the worker inherits the conversation — internal ∧ inherited (ADR 100)", async () => {
    const app = await mkApp(["parent turn", "forked answer"]);
    const parent = await app.createSession();
    await (
      await parent.send({ messages: [{ role: "user", content: "first" }] })
    ).result;
    const content = await parent.tools.dispatch("fork", { task: "carry on" });
    expect(content).toEqual([blocks.text("forked answer")]);

    const [child] = (await app.listSessions({ internal: true })) as SessionRecord[];
    expect(child?.from?.sessionId).toBe(parent.id);
    expect(child?.from?.inherited).toBe(true);
    expect(child?.from?.anchored).toBe(false);
    await app.closeApp();
  });

  it("a named agent runs that root; an unknown name is a typed failure, not a silent copy", async () => {
    const app = await mkApp(["extracted"]);
    const parent = await app.createSession();
    const content = await parent.tools.dispatch("spawn", { task: "extract", agent: "extractor" });
    expect(content).toEqual([blocks.text("extracted")]);

    const failure = await parent.tools
      .dispatch("spawn", { task: "x", agent: "nope" })
      .catch((e) => e);
    const message = failure instanceof Error ? failure.message : JSON.stringify(failure);
    expect(message).toMatch(/no agent named "nope"/);
    expect(new UnknownDelegationAgentError("nope", ["extractor"]).known).toEqual(["extractor"]);
    await app.closeApp();
  });

  it("the handle steers the same child and can stop it", async () => {
    const app = await mkApp(["one", "two"]);
    const parent = await app.createSession();
    // The app builds one Delegation per session this same way; exercise the handle directly.
    const delegation = createDelegation(() => app.getSession(parent.id));
    const handle = await delegation.spawn({ task: "first" });
    expect((await handle.result).response).toBe("one");
    expect((await handle.send("again")).sessionId).toBe(handle.sessionId);
    await handle.abort("done");
    await app.closeApp();
  });
});
