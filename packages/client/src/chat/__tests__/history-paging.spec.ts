import type { SessionHandle, TimelineEntry } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";
import { describe, expect, it } from "vitest";

import { createChat } from "../create-chat.js";
import type { Chat, ChatState } from "../types.js";
import { boundary, entry, result, tickEntry, toolUse } from "./entries.js";

const ask = (executionId: string, text: string): TimelineEntry =>
  entry({ role: "user", content: [blocks.text(text)], metadata: { executionId } });

/** One exchange: the question, `tools` tool ticks, the answer tick, the boundary. */
function exchange(executionId: string, tools: number): TimelineEntry[] {
  const entries = [ask(executionId, `ask ${executionId}`)];
  for (let tick = 1; tick <= tools; tick += 1) {
    const callId = `${executionId}-call-${tick}`;
    entries.push(tickEntry(executionId, tick, [toolUse(callId, "lookup")]));
    entries.push(result(callId, "lookup", [blocks.text("found")]));
  }
  entries.push(tickEntry(executionId, tools + 1, [blocks.text(`answer ${executionId}`)]));
  entries.push(boundary(executionId, "succeeded"));
  return entries;
}

/** A session whose timeline holds the log's last `hydrated` entries and pages the rest in. */
function loggedSession(log: readonly TimelineEntry[], hydrated: number) {
  let head = Math.max(0, log.length - hydrated);
  let window = log.slice(head);
  let failNext = false;
  const reads: number[] = [];
  const listeners = new Set<() => void>();
  const session = {
    id: "session:log",
    timeline: {
      list: () => window,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      hydration: { status: "live" },
      get done() {
        return head === 0;
      },
      loadOlder: async (limit: number) => {
        reads.push(limit);
        await Promise.resolve();
        if (failNext) {
          failNext = false;
          throw new Error("history unavailable");
        }
        const from = Math.max(0, head - limit);
        const page = log.slice(from, head);
        head = from;
        window = [...page, ...window];
        for (const listener of [...listeners]) listener();
        return { entries: page, done: head === 0 };
      },
    },
    status: {
      get: () => "idle",
      subscribe: () => () => undefined,
      onChange: () => () => undefined,
    },
    elicitations: { list: () => [], subscribe: () => () => undefined },
    clientToolCalls: { list: () => [], subscribe: () => () => undefined },
  };
  return {
    session: session as unknown as SessionHandle,
    reads,
    failNextRead: () => (failNext = true),
  };
}

function open(session: SessionHandle, pageSize: number) {
  const chat = createChat(session, { pageSize });
  const snapshots: ChatState[] = [];
  chat.subscribe(() => snapshots.push(chat.snapshot()));
  return { chat, snapshots };
}

const placed = (chat: Chat) =>
  waitFor(() => chat.snapshot().history.status === "live", { description: "first page placed" });

const texts = (state: ChatState) => state.messages.map((message) => message.text);

describe("chat history paging", () => {
  it("the first load shows pageSize messages from what hydration holds, with no read", async () => {
    const log = Array.from({ length: 30 }, (_, index) => exchange(`e${index}`, 0)).flat();
    const { session, reads } = loggedSession(log, 50);
    const { chat } = open(session, 4);
    await placed(chat);

    expect(texts(chat.snapshot())).toEqual(["ask e28", "answer e28", "ask e29", "answer e29"]);
    expect(reads).toEqual([]);
    expect(chat.snapshot().history.done).toBe(false);
    chat.release();
  });

  it("loadOlder() adds one page of messages, revealing held entries before reading", async () => {
    const log = Array.from({ length: 30 }, (_, index) => exchange(`e${index}`, 0)).flat();
    const { session, reads } = loggedSession(log, 12);
    const { chat } = open(session, 4);
    await placed(chat);
    expect(chat.snapshot().messages).toHaveLength(4);

    await chat.loadOlder();
    await waitFor(() => chat.snapshot().messages.length === 8, { description: "second page" });
    expect(reads).toEqual([]);

    await chat.loadOlder();
    await waitFor(() => chat.snapshot().messages.length === 12, { description: "third page" });
    expect(reads.length).toBeGreaterThan(0);

    await chat.loadOlder(1);
    await waitFor(() => chat.snapshot().messages.length === 13, { description: "explicit limit" });
    chat.release();
  });

  it("pages count messages, not entries, across tool-heavy runs", async () => {
    const log = Array.from({ length: 10 }, (_, index) => exchange(`e${index}`, 5)).flat();
    const { session } = loggedSession(log, 5);
    const { chat } = open(session, 6);
    await placed(chat);

    const state = chat.snapshot();
    expect(state.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(state.messages.at(-1)?.run?.toolCalls).toHaveLength(5);
    chat.release();
  });

  it("a page that starts mid-run never shows the partial run; it lands whole", async () => {
    const log = [...exchange("e0", 0), ...exchange("e1", 4), ...exchange("e2", 0)];
    const midRun = log.findIndex(
      (item) => item.kind === "message" && item.message.metadata?.["tickIndex"] === 3,
    );
    const { session } = loggedSession(log, log.length - midRun);
    const { chat, snapshots } = open(session, 3);
    await placed(chat);

    const run = chat.snapshot().messages.find((message) => message.executionId === "e1");
    expect(run?.key).toBe("e1#1");
    expect(run?.run?.ticks.map((tick) => tick.index)).toEqual([1, 2, 3, 4, 5]);
    for (const snapshot of snapshots) {
      for (const message of snapshot.messages) {
        if (message.run !== undefined) expect(message.run.ticks[0]?.index).toBe(1);
      }
    }
    chat.release();
  });

  it("the partial head run is withheld while its earlier ticks are unread", async () => {
    const log = [...exchange("e0", 0), ...exchange("e1", 4), ...exchange("e2", 0)];
    const midRun = log.findIndex(
      (item) => item.kind === "message" && item.message.metadata?.["tickIndex"] === 3,
    );
    const { session, failNextRead } = loggedSession(log, log.length - midRun);
    failNextRead();
    const { chat } = open(session, 10);
    await waitFor(() => chat.snapshot().history.status === "failed", { description: "failed" });

    expect(chat.snapshot().messages.some((message) => message.executionId === "e1")).toBe(false);
    await chat.loadOlder();
    await placed(chat);
    const run = chat.snapshot().messages.find((m) => m.executionId === "e1" && m.run !== undefined);
    expect(run?.key).toBe("e1#1");
    chat.release();
  });

  it("a failed page reports a history error, keeps done unset, and a retry completes it", async () => {
    const log = Array.from({ length: 20 }, (_, index) => exchange(`e${index}`, 0)).flat();
    const { session, failNextRead } = loggedSession(log, 6);
    const { chat } = open(session, 4);
    await placed(chat);

    failNextRead();
    await chat.loadOlder();
    expect(chat.snapshot().error?.kind).toBe("history");
    expect(chat.snapshot().history).toMatchObject({ done: false, loadingOlder: false });

    await chat.loadOlder();
    await waitFor(() => chat.snapshot().messages.length === 8, { description: "retried" });
    expect(chat.snapshot().error).toBeUndefined();
    chat.release();
  });

  it("done holds once every message down to the log's start is shown", async () => {
    const log = Array.from({ length: 5 }, (_, index) => exchange(`e${index}`, 1)).flat();
    const { session, reads } = loggedSession(log, 4);
    const { chat } = open(session, 4);
    await placed(chat);

    while (!chat.snapshot().history.done) await chat.loadOlder();
    expect(chat.snapshot().messages).toHaveLength(10);
    const readCount = reads.length;
    await chat.loadOlder();
    expect(reads).toHaveLength(readCount);
    chat.release();
  });

  it("anchor names the message that was first when the page began", async () => {
    const log = Array.from({ length: 10 }, (_, index) => exchange(`e${index}`, 0)).flat();
    const { session } = loggedSession(log, 50);
    const { chat } = open(session, 2);
    await placed(chat);
    expect(chat.snapshot().history.anchor).toBeUndefined();
    const first = chat.snapshot().messages[0]!.key;

    await chat.loadOlder();
    await waitFor(() => chat.snapshot().messages.length === 4, { description: "page" });
    expect(chat.snapshot().history.anchor).toBe(first);
    expect(chat.snapshot().messages[2]!.key).toBe(first);
    chat.release();
  });

  it("a loadOlder call while a page loads joins it", async () => {
    const log = Array.from({ length: 20 }, (_, index) => exchange(`e${index}`, 0)).flat();
    const { session } = loggedSession(log, 2);
    const { chat } = open(session, 2);
    await placed(chat);

    const first = chat.loadOlder();
    expect(chat.loadOlder()).toBe(first);
    await first;
    await waitFor(() => chat.snapshot().messages.length === 4, { description: "one page" });
    chat.release();
  });
});
