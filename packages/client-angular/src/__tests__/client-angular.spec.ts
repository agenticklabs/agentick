// @vitest-environment happy-dom
import "@angular/compiler";

import { createChat, createClient, type ChatState, type Client } from "@agentick/client";
import { fakeCompiler } from "@agentick/compiler/testing";
import { createGateway } from "@agentick/gateway";
import { FakeLanguageModelExecutor, type MockScriptedRun } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { AdapterDelta, ClientTransport } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { inProcessTransport } from "@agentick/transport-in-process";
import { waitFor } from "@agentick/utils/testing";
import {
  EnvironmentInjector,
  createEnvironmentInjector,
  provideZonelessChangeDetection,
  runInInjectionContext,
  signal,
} from "@angular/core";
import { TestBed } from "@angular/core/testing";
import { BrowserTestingModule, platformBrowserTesting } from "@angular/platform-browser/testing";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  AGENTICK_CLIENT,
  injectChat,
  injectValue,
  provideAgentick,
  type ChatRef,
} from "../index.js";

const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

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

beforeAll(() => {
  TestBed.initTestEnvironment(BrowserTestingModule, platformBrowserTesting());
});

afterEach(async () => {
  TestBed.resetTestingModule();
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function gatewayWith(scripted: readonly MockScriptedRun[]) {
  const executor = new FakeLanguageModelExecutor(
    "client-angular",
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
  cleanups.push(() => gateway.close());
  return gateway;
}

async function providedClient(scripted: readonly MockScriptedRun[]): Promise<Client> {
  return clientOf(await gatewayWith(scripted));
}

async function clientOf(gateway: Awaited<ReturnType<typeof gatewayWith>>): Promise<Client> {
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideAgentick({
        transport: () => inProcessTransport({ gateway }),
      }),
    ],
  });
  const client = await TestBed.inject(AGENTICK_CLIENT);
  await client.whenReady();
  return client;
}

function bindChat(options: Parameters<typeof injectChat>[0]): ChatRef {
  const ref = TestBed.runInInjectionContext(() => injectChat(options));
  TestBed.tick();
  return ref;
}

const assistant = (ref: ChatRef) => ref.messages().filter((m) => m.role === "assistant");

describe("provideAgentick", () => {
  it("creates one client, connects it, and closes it when the injector is destroyed", async () => {
    const gateway = await gatewayWith([]);
    const transports: ClientTransport[] = [];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideAgentick({
          transport: () => {
            const transport = inProcessTransport({ gateway });
            transports.push(transport);
            return transport;
          },
        }),
      ],
    });
    const client = await TestBed.inject(AGENTICK_CLIENT);
    expect(await TestBed.inject(AGENTICK_CLIENT)).toBe(client);
    await client.whenReady();
    expect(client.readiness).toBe("ready");

    TestBed.resetTestingModule();
    await waitFor(() => client.state === "closed", { description: "closed with the injector" });
    expect(transports).toHaveLength(1);
  });
});

describe("injectChat", () => {
  it("pages history by pageSize messages, reporting anchor and done", async () => {
    const gateway = await gatewayWith([streamed(["1"]), streamed(["2"]), streamed(["3"])]);
    const writer = await createClient({ transport: inProcessTransport({ gateway }) });
    await writer.connect();
    cleanups.push(() => writer.close());
    const written = createChat(writer, { app: "travel", sessionId: "session:paged" });
    const off = written.subscribe(() => undefined);
    for (const text of ["one", "two", "three"]) await written.send(text).result;
    off();
    written.release();

    await clientOf(gateway);
    const chat = bindChat(() => ({ app: "travel", sessionId: "session:paged", pageSize: 2 }));
    const texts = () => chat.messages().map((message) => message.text);
    await waitFor(() => chat.history().status === "live", { description: "first page" });
    expect(texts()).toEqual(["three", "3"]);
    expect(chat.history()).toEqual({
      status: "live",
      done: false,
      loadingOlder: false,
      anchor: undefined,
    });

    const first = chat.messages()[0]!.key;
    await chat.loadOlder();
    await waitFor(() => texts().length === 4, { description: "second page" });
    expect(texts()).toEqual(["two", "2", "three", "3"]);
    expect(chat.history().anchor).toBe(first);

    await chat.loadOlder();
    await waitFor(() => chat.history().done, { description: "log start" });
    expect(texts()).toEqual(["one", "1", "two", "2", "three", "3"]);
  });

  it("streams a reply over the in-process transport into one assistant message", async () => {
    await providedClient([streamed(["Hel", "lo ", "there"])]);
    const chat = bindChat(() => ({ app: "travel" }));
    await waitFor(() => chat.status() === "ready", { description: "ready" });

    const turn = chat.send("hi")!;
    await turn.result;
    await waitFor(() => assistant(chat)[0]?.status === "committed", {
      description: "the committed reply",
    });

    expect(chat.messages().map((m) => [m.role, m.text, m.status])).toEqual([
      ["user", "hi", "committed"],
      ["assistant", "Hello there", "committed"],
    ]);
    expect(chat.status()).toBe("ready");
  });

  it("shows the sent message before the server commits it", async () => {
    const gate = deferred();
    await providedClient([streamed(["a", "b"], { at: 2, until: gate.promise })]);
    const chat = bindChat(() => ({ app: "travel" }));
    await waitFor(() => chat.status() === "ready", { description: "ready" });

    const turn = chat.send("hi")!;
    await waitFor(() => chat.messages().length > 0, { description: "the optimistic message" });
    expect(chat.messages()[0]).toMatchObject({
      key: turn.clientId,
      role: "user",
      text: "hi",
    });
    expect(assistant(chat)).toEqual([]);
    gate.resolve();
    await turn.result;
  });

  it("stop aborts the running turn", async () => {
    const gate = deferred();
    await providedClient([streamed(["a1 ", "a2"], { at: 3, until: gate.promise })]);
    const chat = bindChat(() => ({ app: "travel" }));
    await waitFor(() => chat.status() === "ready", { description: "ready" });

    chat.send("a")!.result.catch(() => undefined);
    await waitFor(() => chat.status() === "streaming", { description: "streaming" });
    await chat.stop();
    gate.resolve();
    await waitFor(() => assistant(chat)[0]?.run?.end !== undefined, { description: "run ended" });

    expect(assistant(chat)[0]!.run!.end!.outcome).toBe("aborted");
    expect(chat.error()).toBeUndefined();
  });

  it("releases its store when the injector is destroyed", async () => {
    await providedClient([]);
    const injector = createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
    const chat = runInInjectionContext(injector, () =>
      injectChat(() => ({ app: "travel", sessionId: "s-released" })),
    );
    TestBed.tick();
    const store = chat.chat()!;
    const source = TestBed.inject(AGENTICK_CLIENT);
    const sibling = createChat(source, { app: "travel", sessionId: "s-released" });
    expect(sibling).toBe(store);
    sibling.release();

    injector.destroy();
    const fresh = createChat(source, { app: "travel", sessionId: "s-released" });
    expect(fresh).not.toBe(store);
    fresh.release();
  });

  it("changing the sessionId releases the old store and keeps the signals' identity", async () => {
    await providedClient([]);
    const sessionId = signal("s-one");
    const chat = bindChat(() => ({ app: "travel", sessionId: sessionId() }));
    const { messages, state } = chat;
    const first = chat.chat()!;

    sessionId.set("s-two");
    TestBed.tick();

    expect(chat.chat()).not.toBe(first);
    expect(state().sessionId).toBe("s-two");
    expect(chat.messages).toBe(messages);
    const source = TestBed.inject(AGENTICK_CLIENT);
    const reopened = createChat(source, { app: "travel", sessionId: "s-one" });
    expect(reopened).not.toBe(first);
    reopened.release();
  });

  it("coalesces a streamed reply's notifications into one animation frame", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const paint = () => {
      for (const frame of frames.splice(0)) frame(0);
      return true;
    };
    await providedClient([streamed(["one ", "two ", "three ", "four"])]);
    const chat = bindChat(() => ({ app: "travel" }));
    await waitFor(() => paint() && chat.status() === "ready", { description: "ready" });

    const before: ChatState = chat.state();
    await chat.send("go")!.result;
    expect(frames).toHaveLength(1);
    expect(chat.state()).toBe(before);

    await waitFor(() => paint() && assistant(chat)[0]?.status === "committed", {
      description: "painted reply",
    });
    expect(assistant(chat)[0]!.text).toBe("one two three four");
  });
});

describe("injectValue", () => {
  it("reflects session.status from its opening snapshot", async () => {
    const client = await providedClient([]);
    const app = client.app("travel");
    await app.createSession({ sessionId: "s-status" });
    const status = TestBed.runInInjectionContext(() => injectValue(app.session("s-status").status));
    await waitFor(() => status() === "idle", { description: "the opening snapshot" });
  });
});
