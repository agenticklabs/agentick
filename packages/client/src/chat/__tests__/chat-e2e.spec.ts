import { fakeCompiler } from "@agentick/compiler/testing";
import { createGateway } from "@agentick/gateway";
import { FakeLanguageModelExecutor, type MockScriptedRun } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { jsonSchema, type AdapterDelta, type ContentBlock } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { createTool } from "@agentick/tool-executor/client";
import { droppableInProcessTransport } from "@agentick/transport-in-process/testing";
import { waitFor } from "@agentick/utils/testing";
import { afterEach, describe, expect, it } from "vitest";

import { createClient } from "../../index.js";
import { createChat } from "../create-chat.js";
import type { Chat, ChatState } from "../types.js";

const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** A reply streamed as `chunks`, optionally parked before delta `holdAt`. */
function streamed(chunks: readonly string[], hold?: { at: number; until: Promise<void> }) {
  const text = chunks.join("");
  const deltas: AdapterDelta[] = [
    { type: "message-start", role: "assistant" },
    { type: "content-start", blockIndex: 0, blockType: "text" },
    ...chunks.map((delta) => ({ type: "content-delta" as const, blockIndex: 0, delta })),
    { type: "content-end", blockIndex: 0 },
    { type: "content", blockIndex: 0, content: blocks.text(text) },
    { type: "message-end", stopReason: "end", usage: USAGE },
  ];
  return {
    result: {
      specVersion: "2026-05-08",
      output: [blocks.text(text)],
      stopReason: "end",
      usage: USAGE,
    },
    deltas,
    ...(hold === undefined ? {} : { holdBeforeDelta: { index: hold.at, until: hold.until } }),
  } satisfies MockScriptedRun;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function stack(scripted: readonly MockScriptedRun[]) {
  const executor = new FakeLanguageModelExecutor(
    "chat-e2e",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    { scripted },
  );
  await executor.ready;
  const gateway = await createGateway();
  await gateway.listen();
  await gateway.createApp(null, {
    appId: "travel",
    modelExecutor: executor,
    compiler: fakeCompiler(),
  });
  const transport = droppableInProcessTransport({ gateway });
  const client = await createClient({ transport });
  await client.connect();
  cleanups.push(async () => {
    await client.close();
    await gateway.close();
  });
  return { gateway, transport, client };
}

/** Every snapshot the chat notified with, in order. */
function record(chat: Chat): ChatState[] {
  const snapshots: ChatState[] = [];
  const off = chat.subscribe(() => snapshots.push(chat.snapshot()));
  cleanups.push(async () => {
    off();
    chat.release();
  });
  return snapshots;
}

const keysOf = (state: ChatState) => state.messages.map((message) => message.key);
const assistant = (state: ChatState) => state.messages.filter((m) => m.role === "assistant");

describe("chat store, end to end over the in-process transport", () => {
  it("streams then commits with no duplicate and no gap", async () => {
    const { client } = await stack([streamed(["Hel", "lo ", "there"])]);
    const chat = createChat(client, { app: "travel" });
    const snapshots = record(chat);
    await waitFor(() => chat.snapshot().status === "ready", { description: "ready" });

    const turn = chat.send("hi");
    await turn.result;
    await waitFor(() => assistant(chat.snapshot())[0]?.status === "committed", {
      description: "the committed reply",
    });

    const final = chat.snapshot();
    expect(final.messages.map((m) => [m.role, m.text, m.status])).toEqual([
      ["user", "hi", "committed"],
      ["assistant", "Hello there", "committed"],
    ]);
    expect(final.messages[0]!.key).toBe(turn.clientId);
    expect(final.messages[1]!.key).toBe(`${turn.executionId}#1`);
    for (const snapshot of snapshots) {
      const keys = keysOf(snapshot);
      expect(new Set(keys).size).toBe(keys.length);
    }
    const firstStreamed = snapshots.findIndex((s) => assistant(s).length > 0);
    expect(firstStreamed).toBeGreaterThan(-1);
    for (const snapshot of snapshots.slice(firstStreamed)) {
      expect(assistant(snapshot).map((m) => m.key)).toEqual([`${turn.executionId}#1`]);
    }
  });

  it("status is submitted until the run's first part", async () => {
    const gate = deferred();
    const { client } = await stack([streamed(["a", "b"], { at: 2, until: gate.promise })]);
    const chat = createChat(client, { app: "travel" });
    const snapshots = record(chat);
    await waitFor(() => chat.snapshot().status === "ready", { description: "ready" });

    const turn = chat.send("hi");
    await waitFor(() => chat.snapshot().status === "submitted", { description: "submitted" });
    expect(assistant(chat.snapshot())).toEqual([]);
    gate.resolve();
    await turn.result;
    await waitFor(() => chat.snapshot().status === "ready", { description: "ready again" });

    const statuses = snapshots.map((s) => s.status);
    const lastSubmitted = statuses.lastIndexOf("submitted");
    const firstPart = snapshots.findIndex((s) => assistant(s).some((m) => m.parts.length > 0));
    expect(lastSubmitted).toBeLessThan(firstPart);
    expect(statuses.slice(firstPart)).not.toContain("submitted");
  });

  it("reconnect mid-stream resubscribes and the turn completes", async () => {
    const gate = deferred();
    const { client, transport } = await stack([
      streamed(["one ", "two ", "three"], { at: 3, until: gate.promise }),
      streamed(["after"]),
    ]);
    const chat = createChat(client, { app: "travel" });
    const snapshots = record(chat);
    await waitFor(() => chat.snapshot().status === "ready", { description: "ready" });

    const turn = chat.send("hi");
    turn.result.catch(() => undefined);
    await waitFor(() => chat.snapshot().streaming?.text === "one ", {
      description: "the first delta",
    });
    await transport.drop();
    gate.resolve();
    await waitFor(
      () =>
        client.readiness === "ready" &&
        chat.snapshot().status === "ready" &&
        assistant(chat.snapshot())[0]?.status === "committed",
      { description: "the turn committed after the reconnect", timeoutMs: 3_000 },
    );

    const settled = chat.snapshot();
    expect(settled.error).toBeUndefined();
    expect(assistant(settled).map((m) => [m.key, m.text])).toEqual([
      [`${turn.executionId}#1`, "one two three"],
    ]);
    expect(snapshots.every((s) => s.error === undefined)).toBe(true);

    const next = chat.send("again");
    await next.result;
    await waitFor(() => assistant(chat.snapshot()).at(-1)?.text === "after", {
      description: "a later send streams normally",
    });
    expect(chat.snapshot().messages.map((m) => m.text)).toEqual([
      "hi",
      "one two three",
      "again",
      "after",
    ]);
  });

  it("a refused send withdraws its optimistic message", async () => {
    const { client } = await stack([streamed(["never"])]);
    const chat = createChat(client, { app: "travel", sessionId: "session:refused" });
    const snapshots = record(chat);
    await waitFor(() => chat.snapshot().status === "ready", { description: "ready" });

    const content: ContentBlock[] = [
      blocks.text("look"),
      { type: "image", source: { type: "base64", data: "data:image/png;base64,AAAA" } },
    ];
    const turn = chat.send({ content });
    await expect(turn.result).rejects.toBeDefined();
    await waitFor(() => chat.snapshot().error !== undefined, { description: "the refusal" });

    const refusedAt = snapshots.findIndex((s) => s.error !== undefined);
    for (const snapshot of snapshots.slice(refusedAt)) {
      expect(keysOf(snapshot)).not.toContain(turn.clientId);
    }
    const error = chat.snapshot().error!;
    expect(error.kind).toBe("refused");
    expect(error.draft?.content).toEqual(content);
    expect(snapshots[refusedAt - 1]?.messages.some((m) => m.key === turn.clientId)).toBe(true);

    const session = await chat.session;
    const page = await session.timeline.history({ limit: 50 }).catch(() => ({ entries: [] }));
    const clientIds = page.entries.flatMap((tagged) =>
      tagged.entry.kind === "message" ? [tagged.entry.message.metadata?.["clientId"]] : [],
    );
    expect(clientIds).not.toContain(turn.clientId);
  });

  it("optimistic dedupe survives hydration overlap", async () => {
    const { client } = await stack([streamed(["first"]), streamed(["second"])]);
    const chat = createChat(client, { app: "travel" });
    const snapshots = record(chat);
    await waitFor(() => chat.snapshot().status === "ready", { description: "ready" });

    const first = chat.send("one");
    await first.result;
    const second = chat.send("two");
    await second.result;
    await waitFor(() => assistant(chat.snapshot()).at(-1)?.status === "committed", {
      description: "both committed",
      timeoutMs: 2_000,
    });
    await chat.loadOlder(10);
    await waitFor(() => !chat.snapshot().history.loadingOlder, { description: "page merged" });

    expect(chat.snapshot().messages.map((m) => m.key)).toEqual([
      first.clientId,
      `${first.executionId}#1`,
      second.clientId,
      `${second.executionId}#1`,
    ]);
    for (const snapshot of snapshots) {
      const keys = keysOf(snapshot);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it("pages history by message over a real log: whole runs, pageSize pages, done at the start", async () => {
    const toolTurn = (index: number): MockScriptedRun => ({
      result: {
        specVersion: "2026-05-08",
        output: [{ type: "tool_use", toolUseId: `call-${index}`, name: "lookup", input: {} }],
        toolCalls: [{ id: `call-${index}`, name: "lookup", input: {} }],
        stopReason: "tool_use",
      },
    });
    const turns = 11;
    const { client, gateway } = await stack([
      ...Array.from({ length: turns }, (_, index) => [
        toolTurn(index),
        streamed([`answer ${index}`]),
      ]).flat(),
      streamed(["last"]),
    ]);
    const lookup = createTool<Record<string, never>>({
      name: "lookup",
      description: "Look something up",
      inputSchema: jsonSchema<Record<string, never>>({ type: "object", properties: {} }),
      handler: () => "found",
    });
    const writer = createChat(client, { app: "travel" });
    record(writer);
    writer.useTools([lookup]);
    await waitFor(() => writer.snapshot().status === "ready", { description: "ready" });
    for (let index = 0; index < turns; index += 1) await writer.send(`ask ${index}`).result;
    await writer.send("finally").result;

    const reader = await createClient({ transport: droppableInProcessTransport({ gateway }) });
    await reader.connect();
    cleanups.push(() => reader.close());
    const chat = createChat(reader, { app: "travel", sessionId: writer.sessionId, pageSize: 3 });
    const snapshots = record(chat);
    await waitFor(() => chat.snapshot().history.status === "live", { description: "first page" });
    const hydratedHead = (await chat.session).timeline.list()[0];
    expect(hydratedHead?.kind === "message" && hydratedHead.message.metadata?.["tickIndex"]).toBe(
      2,
    );
    expect(chat.snapshot().messages.map((message) => message.text)).toEqual([
      "answer 10",
      "finally",
      "last",
    ]);

    await chat.loadOlder();
    await waitFor(() => chat.snapshot().messages.length === 6, { description: "second page" });
    expect(chat.snapshot().history.done).toBe(false);

    while (!chat.snapshot().history.done) await chat.loadOlder();
    const final = chat.snapshot();
    expect(final.messages).toHaveLength(turns * 2 + 2);
    expect(final.messages[0]?.text).toBe("ask 0");
    expect(assistant(final)[1]?.run?.ticks.map((tick) => tick.index)).toEqual([1, 2]);
    for (const snapshot of snapshots) {
      const keys = keysOf(snapshot);
      expect(new Set(keys).size).toBe(keys.length);
      for (const message of assistant(snapshot)) {
        expect(message.run?.ticks[0]?.index).toBe(1);
      }
    }
  });

  it("stop aborts only its own run", async () => {
    const gateA = deferred();
    const gateB = deferred();
    const { client } = await stack([
      streamed(["a1 ", "a2"], { at: 3, until: gateA.promise }),
      streamed(["b1 ", "b2"], { at: 3, until: gateB.promise }),
    ]);
    const chatA = createChat(client, { app: "travel" });
    const chatB = createChat(client, { app: "travel" });
    record(chatA);
    record(chatB);
    await waitFor(
      () => chatA.snapshot().status === "ready" && chatB.snapshot().status === "ready",
      {
        description: "ready",
      },
    );

    const turnA = chatA.send("a");
    turnA.result.catch(() => undefined);
    await waitFor(() => chatA.snapshot().streaming !== undefined, { description: "A streaming" });
    const turnB = chatB.send("b");
    await waitFor(() => chatB.snapshot().streaming !== undefined, { description: "B streaming" });

    await chatA.stop();
    gateA.resolve();
    gateB.resolve();
    await turnB.result;
    await waitFor(
      () =>
        assistant(chatA.snapshot())[0]?.run?.end !== undefined &&
        assistant(chatB.snapshot())[0]?.run?.end !== undefined,
      { description: "both runs ended", timeoutMs: 2_000 },
    );

    expect(assistant(chatA.snapshot())[0]!.run!.end!.outcome).toBe("aborted");
    expect(assistant(chatB.snapshot())[0]!.run!.end!.outcome).toBe("succeeded");
    expect(chatA.snapshot().error).toBeUndefined();
  });
  it("a browser tool registered with useTools answers the call and its result folds into the part", async () => {
    const { client } = await stack([
      {
        result: {
          specVersion: "2026-05-08",
          output: [
            {
              type: "tool_use",
              toolUseId: "call-1",
              name: "open_tab",
              input: { url: "https://a.test" },
            },
          ],
          toolCalls: [{ id: "call-1", name: "open_tab", input: { url: "https://a.test" } }],
          stopReason: "tool_use",
        },
      },
      streamed(["opened"]),
    ]);
    const opened: string[] = [];
    const openTab = createTool<{ url: string }>({
      name: "open_tab",
      description: "Open a URL",
      inputSchema: jsonSchema<{ url: string }>({
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      }),
      handler: ({ url }) => {
        opened.push(url);
        return `opened ${url}`;
      },
    });
    const chat = createChat(client, { app: "travel" });
    record(chat);
    const off = chat.useTools([openTab]);
    await waitFor(() => chat.snapshot().status === "ready", { description: "ready" });

    await chat.send("open it").result;
    await waitFor(() => assistant(chat.snapshot()).at(-1)?.text === "opened", {
      description: "the follow-up tick",
      timeoutMs: 2_000,
    });

    expect(opened).toEqual(["https://a.test"]);
    const call = assistant(chat.snapshot())
      .flatMap((message) => message.parts)
      .find((part) => part.type === "tool-call");
    expect(call).toMatchObject({
      type: "tool-call",
      name: "open_tab",
      state: "succeeded",
      input: { url: "https://a.test" },
      result: { text: "opened https://a.test", isError: false },
    });
    off();
  });
});
