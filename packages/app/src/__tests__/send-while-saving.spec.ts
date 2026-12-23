/** A turn's last entries take real I/O to save. A message that arrives meanwhile waits its turn. */

import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { TimelineEntry } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { MemoryTimelineStore } from "@agentick/timeline";
import { describe, expect, it } from "vitest";

import { createApp } from "../index.js";

const says = (text: string) => ({
  result: {
    specVersion: "2026-05-08" as const,
    output: [blocks.text(text)],
    stopReason: "end" as const,
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  },
});
const user = (content: string) => ({ messages: [{ role: "user" as const, content }] });

class SlowTimelineStore extends MemoryTimelineStore {
  onBoundary = (): void => {};
  override async append(...args: Parameters<MemoryTimelineStore["append"]>) {
    if (args[1].some((entry: TimelineEntry) => entry.kind === "boundary")) this.onBoundary();
    await new Promise((resolve) => setTimeout(resolve, 5));
    return super.append(...args);
  }
}

describe("a message sent while the last turn is being saved", () => {
  it("runs as the next turn, and the process keeps going", async () => {
    const timeline = new SlowTimelineStore();
    const executor = new FakeLanguageModelExecutor(
      "model",
      new MemoryJournal(),
      new LocalEventBus(),
      new LocalInbox(),
      { scripted: [says("first"), says("second")] } as never,
    );
    await executor.ready;
    const app = await createApp(() => [], {
      modelExecutor: executor,
      target: {
        kind: "language-model",
        provider: "mock",
        modelId: "mock-v1",
        capabilities: { supportsStreaming: true },
      },
      timeline: { store: timeline },
    } as never);
    const session = await app.createSession({ sessionId: "chat" });

    const saving = new Promise<void>((resolve) => void (timeline.onBoundary = resolve));
    const first = await session.send(user("one"));
    await saving;
    const second = await session.send(user("two"));

    expect(second.executionId).not.toBe(first.executionId);
    await second.result;
    const roles = session.timeline
      .read()
      .entries.map((e) => (e.kind === "message" ? e.message.role : e.kind));
    expect(roles).toEqual(["user", "assistant", "boundary", "user", "assistant", "boundary"]);
    await app.closeApp();
  });
});
