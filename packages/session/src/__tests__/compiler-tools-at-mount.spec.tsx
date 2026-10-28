/**
 * A tool the tree mounts is in the registry before the first tick. The tick's
 * allowlist hooks read the registry at tick start, and the per-tick compiler
 * sync lands only after that tick's render — so without this, a fresh
 * session's first tick could not advertise what its own tree declared.
 */

import React from "react";
import { describe, expect, it } from "vitest";

import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { ElicitationHarness } from "@agentick/elicitation";
import { InMemoryHandlerResolver, ToolExecutorHarness } from "@agentick/tool-executor";
import { LoopExecutorHarness } from "@agentick/loop-executor";
import { CompilerHarness, System, useData } from "@agentick/compiler-react";
import type { ExecutionTarget } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import { SessionHarness } from "../harness.js";

const target: ExecutionTarget = {
  kind: "language-model",
  provider: "mock",
  modelId: "mock-v1",
  capabilities: { supportsTools: true, supportsStreaming: false, contextWindow: 1000 },
};

function Agent() {
  return React.createElement(
    React.Fragment,
    null,
    React.createElement(System, null, "hi"),
    React.createElement("tool", {
      name: "done",
      description: "Ends the turn.",
      inputSchema: { type: "object", properties: {} },
      exposure: ["model"],
      handlerRef: "handlers/done",
    }),
  );
}

describe("compiler tools at mount", () => {
  it("a tool the tree mounts is registered under the compiler scope before any tick", async () => {
    const journal = new MemoryJournal();
    const bus = new LocalEventBus();
    const inbox = new LocalInbox();
    const compiler = new CompilerHarness("ctm-r", journal, bus, inbox);
    const loop = new LoopExecutorHarness("ctm-l", journal, bus, inbox);
    const elicitation = new ElicitationHarness("ctm:elicitation", journal, bus, inbox);
    const tools = new ToolExecutorHarness("ctm-t", journal, bus, inbox, {
      handlerResolver: new InMemoryHandlerResolver(),
      elicitation,
    });
    const executor = new FakeLanguageModelExecutor("ctm-exec", new MemoryJournal(), bus, inbox, {
      scripted: [
        {
          result: {
            specVersion: "2026-05-08",
            output: [blocks.text("done")],
            stopReason: "end",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        },
      ],
    });
    await Promise.all([compiler.ready, loop.ready, tools.ready, elicitation.ready, executor.ready]);

    const session = new SessionHarness(journal, bus, inbox, {
      sessionId: "ctm-s",
      agent: React.createElement(Agent),
      compiler,
      loop,
      modelExecutor: executor,
      toolExecutor: tools,
      target,
    });
    await session.ready;
    await session.mountReady;

    const bound = tools.tools.list({ exposure: "model" }).find((t) => t.name === "done");
    expect(bound?.binding).toMatchObject({ scope: "compiler" });
  });
});

describe("compiler tools at mount, tree suspended on data", () => {
  it("binds what the settled first render declared before the first send", async () => {
    const journal = new MemoryJournal();
    const bus = new LocalEventBus();
    const inbox = new LocalInbox();
    const compiler = new CompilerHarness("cts-r", journal, bus, inbox);
    const loop = new LoopExecutorHarness("cts-l", journal, bus, inbox);
    const elicitation = new ElicitationHarness("cts:elicitation", journal, bus, inbox);
    const tools = new ToolExecutorHarness("cts-t", journal, bus, inbox, {
      handlerResolver: new InMemoryHandlerResolver(),
      elicitation,
    });
    const executor = new FakeLanguageModelExecutor("cts-exec", new MemoryJournal(), bus, inbox, {
      scripted: [],
    });
    await Promise.all([compiler.ready, loop.ready, tools.ready, elicitation.ready, executor.ready]);

    let release: (() => void) | undefined;
    const gate = new Promise<string>((resolve) => {
      release = () => resolve("who");
    });
    function Slow() {
      const who = useData("who", () => gate);
      return React.createElement(System, null, who);
    }
    const Suspending = () =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Slow),
        React.createElement("tool", {
          name: "done",
          description: "Ends the turn.",
          inputSchema: { type: "object", properties: {} },
          exposure: ["model"],
          handlerRef: "handlers/done",
        }),
      );

    const session = new SessionHarness(journal, bus, inbox, {
      sessionId: "cts-s",
      agent: React.createElement(Suspending),
      compiler,
      loop,
      modelExecutor: executor,
      toolExecutor: tools,
      target,
    });
    await session.ready;
    await session.mountReady;
    const names = () => tools.tools.list({ exposure: "model" }).map((t) => t.name);
    // Suspended at mount: committed nothing, declared nothing.
    expect(names()).not.toContain("done");

    release!();
    await session.treeReady;
    expect(names()).toContain("done");
  });
});
