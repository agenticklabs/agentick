/**
 * The gate ADR 109 named: a session whose process died mid-turn is reopened
 * over a journal that outlived the process, re-driven, and completes under its
 * original executionId, with the execution's terminal a durable claim in the
 * ledger. The crash state is seeded as in `@agentick/app`'s own resume suite.
 */

import React from "react";
import { describe, expect, it } from "vitest";
import { Effect } from "effect";

import { createApp } from "@agentick/app/react";
import { createLedger, memory } from "@agentick/ledger";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox } from "@agentick/runtime";
import { InMemorySessionStore } from "@agentick/session";
import { MemoryTimelineStore } from "@agentick/timeline";
import { stubStoreCtx } from "@agentick/store";
import { waitFor } from "@agentick/utils/testing";
import type { ExecutionTarget, TimelineEntry, UsageStats } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import { createLedgerJournal } from "../index.js";

function PlainAgent() {
  return React.createElement(
    React.Fragment,
    null,
    React.createElement("section" as never, { id: "system", audience: "model" }, "Be helpful."),
  );
}

const target: ExecutionTarget = {
  kind: "language-model",
  provider: "mock",
  modelId: "mock-v1",
  capabilities: { supportsTools: true, supportsStreaming: true },
};

const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 } as UsageStats;
const CRASHED = "exec:crashed";

function crashedTimeline(): TimelineEntry[] {
  return [
    {
      kind: "message",
      message: {
        id: "in-1",
        role: "user",
        content: [blocks.text("remember: OPAL")],
        ts: 0,
        metadata: { executionId: CRASHED },
      },
    },
    {
      kind: "message",
      message: {
        id: "as-1",
        role: "assistant",
        content: [blocks.text("working on it")],
        ts: 0,
        metadata: { executionId: CRASHED, tickId: "tick-1", tickIndex: 1 },
      },
    },
  ];
}

describe("execution resume over a ledger journal", () => {
  it("completes the crashed turn under its original executionId, and the execution's terminal is in the ledger", async () => {
    const ledger = createLedger(memory({ partitions: 1 }));
    const journal = createLedgerJournal(ledger);

    const sessionStore = new InMemorySessionStore();
    const timelineStore = new MemoryTimelineStore();
    await timelineStore.append("victim:timeline", crashedTimeline(), stubStoreCtx());
    await sessionStore.put(
      {
        id: "victim",
        createdAt: 0,
        updatedAt: 0,
        status: "running",
        currentExecutionId: CRASHED,
        executionCount: 1,
        usage,
      },
      stubStoreCtx(),
    );
    const executor = new FakeLanguageModelExecutor(
      "resume-over-ledger",
      journal,
      new LocalEventBus(),
      new LocalInbox(),
      {
        scripted: {
          result: {
            specVersion: "2026-05-08",
            output: [blocks.text("recovered")],
            stopReason: "end",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        },
      },
    );
    await executor.ready;
    const app = await createApp(React.createElement(PlainAgent), {
      modelExecutor: executor,
      target,
      journal,
      sessions: { store: sessionStore },
      timeline: { store: timelineStore },
      onInterruptedExecution: () => "resume",
    });

    const session = await app.resumeSession("victim");
    await waitFor(() => session!.timeline.executionCursor(CRASHED)?.boundary !== undefined, {
      timeoutMs: 5000,
    });
    const cursor = session!.timeline.executionCursor(CRASHED)!;
    expect(cursor.boundary).toBe("succeeded");
    expect(cursor.lastTickIndex).toBe(2);

    const terminal = await Effect.runPromise(journal.lookupTerminal(`loop:execution:${CRASHED}`));
    expect(terminal.some).toBe(true);
    expect(await ledger.info("op/loop:execution:exec:crashed")).toMatchObject({ sealed: true });

    await app.closeApp();
    await journal.close();
  });
});
