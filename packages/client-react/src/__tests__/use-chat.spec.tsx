/** @jsxImportSource react */
// @vitest-environment happy-dom

import { StrictMode, type ReactNode } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createChat, createClient, type Client } from "@agentick/client";
import { fakeCompiler } from "@agentick/compiler/testing";
import { createGateway } from "@agentick/gateway";
import { FakeLanguageModelExecutor, type MockScriptedRun } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { AdapterDelta, ClientTransport, SessionHandle } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { droppableInProcessTransport } from "@agentick/transport-in-process/testing";

import { AgentickProvider, useClient } from "../provider.js";
import { useChat, type UseChatResult } from "../use-chat.js";
import { useSession } from "../use-session.js";
import { useValue } from "../use-value.js";

const USAGE = {
  inputTokens: 1,
  outputTokens: 1,
  totalTokens: 2,
};

function streamed(chunks: readonly string[], hold?: Promise<void>): MockScriptedRun {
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
    ...(hold === undefined ? {} : { holdBeforeDelta: { index: 3, until: hold } }),
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

/** The transport, with `session/send` parked until `until` resolves: the optimistic window, widened. */
function holdingSends(transport: ClientTransport, until: Promise<void>): ClientTransport {
  return new Proxy(transport, {
    get(target, key) {
      if (key === "request") {
        return async (...args: Parameters<ClientTransport["request"]>) => {
          if (args[0] === "session/send") await until;
          return target.request(...args);
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const teardowns: (() => Promise<void>)[] = [];
afterEach(async () => {
  cleanup();
  for (const teardown of teardowns.splice(0).reverse()) await teardown();
});

async function gatewayTransport(scripted: readonly MockScriptedRun[]): Promise<ClientTransport> {
  return droppableInProcessTransport({ gateway: await gatewayWith(scripted) });
}

async function gatewayWith(scripted: readonly MockScriptedRun[]) {
  const executor = new FakeLanguageModelExecutor(
    "use-chat",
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
  teardowns.push(() => gateway.close());
  return gateway;
}

/** The client promise itself: `createChat` keys its stores by the source's identity. */
async function connectedClient(): Promise<{ pending: Promise<Client> }> {
  const pending = createClient({ transport: await gatewayTransport([]) });
  const client = await pending;
  await client.connect();
  teardowns.push(() => client.close());
  return { pending };
}

/** Renders `useChat` and records every result it rendered with. */
function Chat(props: {
  sessionId?: string;
  pageSize?: number;
  renders: UseChatResult[];
  label?: string;
}) {
  const chat = useChat({
    app: "travel",
    sessionId: props.sessionId,
    pageSize: props.pageSize,
  });
  props.renders.push(chat);
  const label = props.label ?? "chat";
  return (
    <section aria-label={label}>
      <output data-testid={`${label}-status`}>{chat.status}</output>
      {chat.messages.map((message) => (
        <p key={message.key} data-testid={`${label}-${message.role}`} data-status={message.status}>
          {message.text}
        </p>
      ))}
    </section>
  );
}

function SessionStatus({ session }: { session: SessionHandle }) {
  const status = useValue(session.status);
  return <output data-testid="session-status">{status ?? "none"}</output>;
}

const last = (renders: readonly UseChatResult[]): UseChatResult => renders.at(-1)!;
const assistants = (result: UseChatResult) => result.messages.filter((m) => m.role === "assistant");

describe("useChat over the in-process transport", () => {
  it("pages history by pageSize messages, reporting anchor and done", async () => {
    const gateway = await gatewayWith([streamed(["1"]), streamed(["2"]), streamed(["3"])]);
    const writer = await createClient({ transport: droppableInProcessTransport({ gateway }) });
    await writer.connect();
    teardowns.push(() => writer.close());
    const written = createChat(writer, { app: "travel", sessionId: "session:paged" });
    const off = written.subscribe(() => undefined);
    for (const text of ["one", "two", "three"]) await written.send(text).result;
    off();
    written.release();

    const renders: UseChatResult[] = [];
    render(
      <AgentickProvider transport={droppableInProcessTransport({ gateway })}>
        <Chat sessionId="session:paged" pageSize={2} renders={renders} />
      </AgentickProvider>,
    );
    const texts = () => last(renders).messages.map((message) => message.text);
    await waitFor(() => expect(last(renders).history.status).toBe("live"));
    expect(texts()).toEqual(["three", "3"]);
    expect(last(renders).history).toEqual({
      status: "live",
      done: false,
      loadingOlder: false,
      anchor: undefined,
    });

    const first = last(renders).messages[0]!.key;
    await act(() => last(renders).loadOlder());
    await waitFor(() => expect(texts()).toEqual(["two", "2", "three", "3"]));
    expect(last(renders).history.anchor).toBe(first);

    await act(() => last(renders).loadOlder());
    await waitFor(() => expect(last(renders).history.done).toBe(true));
    expect(texts()).toEqual(["one", "1", "two", "2", "three", "3"]);
  });

  it("shows the optimistic message at once, streams the reply, and ends with one assistant message", async () => {
    const sendGate = deferred();
    const streamGate = deferred();
    const transport = holdingSends(
      await gatewayTransport([streamed(["Hel", "lo ", "there"], streamGate.promise)]),
      sendGate.promise,
    );
    const renders: UseChatResult[] = [];
    render(
      <AgentickProvider transport={transport}>
        <Chat renders={renders} />
      </AgentickProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("chat-status").textContent).toBe("ready"));

    act(() => void last(renders).send("hi"));
    await waitFor(() => expect(screen.getByTestId("chat-user").textContent).toBe("hi"));
    expect(screen.getByTestId("chat-user").dataset["status"]).toBe("pending");
    expect(last(renders).status).toBe("submitted");

    sendGate.resolve();
    await waitFor(() => expect(screen.getByTestId("chat-assistant").textContent).toBe("Hel"));
    expect(last(renders).status).toBe("streaming");
    streamGate.resolve();
    await waitFor(() =>
      expect(screen.getByTestId("chat-assistant").dataset["status"]).toBe("committed"),
    );

    expect(screen.getByTestId("chat-assistant").textContent).toBe("Hello there");
    expect(screen.getAllByTestId("chat-assistant")).toHaveLength(1);
    expect(screen.getByTestId("chat-user").dataset["status"]).toBe("committed");
    const committedKey = assistants(last(renders))[0]!.key;
    const streamedKeys = renders.flatMap((result) => result.streaming?.key ?? []);
    expect(streamedKeys.length).toBeGreaterThan(0);
    expect(new Set(streamedKeys)).toEqual(new Set([committedKey]));
    for (const result of renders) {
      const keys = result.messages.map((m) => m.key);
      expect(new Set(keys).size).toBe(keys.length);
      expect(assistants(result).length).toBeLessThanOrEqual(1);
    }
  });

  it("stop() ends only its own run", async () => {
    const gateA = deferred();
    const gateB = deferred();
    const transport = await gatewayTransport([
      streamed(["a1 ", "a2"], gateA.promise),
      streamed(["b1 ", "b2"], gateB.promise),
    ]);
    const rendersA: UseChatResult[] = [];
    const rendersB: UseChatResult[] = [];
    render(
      <AgentickProvider transport={transport}>
        <Chat label="a" renders={rendersA} />
        <Chat label="b" renders={rendersB} />
      </AgentickProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId("a-status").textContent).toBe("ready");
      expect(screen.getByTestId("b-status").textContent).toBe("ready");
    });

    act(
      () =>
        void last(rendersA)
          .send("a")
          .result.catch(() => undefined),
    );
    await waitFor(() => expect(last(rendersA).streaming).toBeDefined());
    act(() => void last(rendersB).send("b"));
    await waitFor(() => expect(last(rendersB).streaming).toBeDefined());

    await act(() => last(rendersA).stop());
    gateA.resolve();
    gateB.resolve();
    await waitFor(() => {
      expect(assistants(last(rendersA))[0]?.run?.end?.outcome).toBe("aborted");
      expect(assistants(last(rendersB))[0]?.run?.end?.outcome).toBe("succeeded");
    });
    expect(last(rendersA).error).toBeUndefined();
  });

  it("holds one store under StrictMode and releases it on unmount", async () => {
    const { pending: client } = await connectedClient();
    const renders: UseChatResult[] = [];
    const view = render(
      <StrictMode>
        <AgentickProvider client={client}>
          <Chat sessionId="session:strict" renders={renders} />
        </AgentickProvider>
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByTestId("chat-status").textContent).toBe("ready"));

    const probe = createChat(client, {
      app: "travel",
      sessionId: "session:strict",
    });
    expect(probe.snapshot().messages).toBe(last(renders).messages);
    probe.release();

    view.unmount();
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const fresh = createChat(client, {
      app: "travel",
      sessionId: "session:strict",
    });
    expect(fresh.snapshot().messages).not.toBe(last(renders).messages);
    fresh.release();
  });
});

describe("AgentickProvider", () => {
  it("creates one connected client under StrictMode and closes it on unmount", async () => {
    const transport = await gatewayTransport([]);
    const seen = new Set<Client>();
    function Probe(): ReactNode {
      const client = useClient();
      if (client !== undefined) seen.add(client);
      return null;
    }
    const view = render(
      <StrictMode>
        <AgentickProvider transport={transport}>
          <Probe />
        </AgentickProvider>
      </StrictMode>,
    );
    await waitFor(() => expect([...seen].map((client) => client.readiness)).toEqual(["ready"]));
    const [client] = seen;

    view.unmount();
    await waitFor(() => expect(client!.state).toBe("closed"));
  });

  it("serves a caller-owned client that connects after the hooks subscribed", async () => {
    const client = await createClient({ transport: await gatewayTransport([streamed(["hey"])]) });
    teardowns.push(() => client.close());
    const renders: UseChatResult[] = [];
    function Status(): ReactNode {
      const session = useSession({ app: "travel", sessionId: "session:late" });
      return session === undefined ? null : <SessionStatus session={session} />;
    }
    render(
      <AgentickProvider client={client}>
        <Status />
        <Chat sessionId="session:late" renders={renders} />
      </AgentickProvider>,
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(client.state).toBe("idle");

    await act(() => client.connect());
    await waitFor(() => expect(screen.getByTestId("chat-status").textContent).toBe("ready"));
    await act(() => last(renders).send("hi").result);

    await waitFor(() =>
      expect(screen.getByTestId("chat-assistant").dataset["status"]).toBe("committed"),
    );
    expect(screen.getByTestId("chat-user").dataset["status"]).toBe("committed");
    await waitFor(() => expect(screen.getByTestId("session-status").textContent).toBe("idle"));
  });

  it("useValue renders a ChannelView's current value", async () => {
    const transport = await gatewayTransport([streamed(["done"])]);
    const renders: UseChatResult[] = [];
    function Status(): ReactNode {
      const session = useSession({
        app: "travel",
        sessionId: "session:status",
      });
      return session === undefined ? null : <SessionStatus session={session} />;
    }
    render(
      <AgentickProvider transport={transport}>
        <Status />
        <Chat sessionId="session:status" renders={renders} />
      </AgentickProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("chat-status").textContent).toBe("ready"));
    expect(screen.getByTestId("session-status").textContent).toBe("none");

    await act(() => last(renders).send("hi").result);
    await waitFor(() => expect(screen.getByTestId("session-status").textContent).toBe("idle"));
  });
});
