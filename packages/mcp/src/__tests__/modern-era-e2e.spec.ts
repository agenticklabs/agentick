/**
 * A session's tools on a server that speaks 2026-07-28, end to end: the SDK's
 * `createMcpHandler` serving an `McpServer`, reached through `withMCP` over a
 * Streamable HTTP transport whose `fetch` is the handler itself.
 *
 * On this revision a server asks for input by returning `input_required` instead
 * of sending a request, and a long call may come back as a task (the Tasks
 * extension). Both must reach the user the way an elicitation always has: as an
 * elicitation in the session, answered there.
 */

import React from "react";
import { Chunk, Effect, Stream } from "effect";
import { describe, expect, it, vi } from "vitest";

import { createApp } from "@agentick/app/react";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { EventEnvelope } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import {
  acceptedContent,
  createMcpHandler,
  inputRequired,
  McpServer,
} from "@modelcontextprotocol/server";
import { InMemoryTaskStore, TasksExtension } from "@modelcontextprotocol/server/ext/tasks";

import { NoneAuth, StreamableHTTPClientTransport, withMCP } from "../index.js";

const Agent = (): React.ReactElement => React.createElement("message", { role: "user" }, "hello");

/** An embedded elicitation asking for a name. */
function askName(message: string) {
  return inputRequired.elicit({
    message,
    requestedSchema: {
      type: "object",
      properties: { name: { type: "string", title: "Name" } },
      required: ["name"],
    },
  });
}

function modernServer(): ReturnType<typeof createMcpHandler> {
  const store = new InMemoryTaskStore();
  const tasks = new TasksExtension(store);
  return createMcpHandler(() => {
    const server = new McpServer({ name: "modern", version: "1.0.0" }, { extensions: [tasks] });
    server.registerTool(
      "greet",
      { description: "asks a name, then greets", annotations: { readOnlyHint: true } },
      async (ctx) => {
        const answer = acceptedContent<{ name: string }>(ctx.mcpReq.inputResponses, "name");
        if (answer === undefined) {
          return inputRequired({
            inputRequests: {
              name: askName("What is your name?"),
            },
          });
        }
        return { content: [blocks.text(`Hello, ${answer.name}`)] };
      },
    );
    server.registerTool(
      "survey",
      { description: "a long call that asks midway", annotations: { readOnlyHint: true } },
      async (ctx) => {
        const handle = await tasks.create(ctx);
        const work = store.handle(handle.taskId);
        void (async () => {
          const responses = await work.requireInput({
            name: askName("Who is asking?"),
          });
          const name = acceptedContent<{ name: string }>(responses, "name")?.name ?? "nobody";
          await work.complete({ content: [blocks.text(`Surveyed for ${name}`)] });
        })();
        return handle;
      },
    );
    server.registerTool(
      "forever",
      { description: "a task that never finishes", annotations: { readOnlyHint: true } },
      async (ctx) => await tasks.create(ctx, { pollIntervalMs: 10 }),
    );
    return server;
  });
}

async function mkExecutor(): Promise<FakeLanguageModelExecutor> {
  const exec = new FakeLanguageModelExecutor(
    "modern-exec",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      scripted: [
        { result: { specVersion: "2026-05-08", output: [blocks.text("ok")], stopReason: "end" } },
      ],
    },
  );
  await exec.ready;
  return exec;
}

interface EnvelopeWithMetadata extends EventEnvelope {
  readonly metadata?: Readonly<{ readonly correlationId?: string }>;
}

function nextElicitation(bus: LocalEventBus): Promise<string> {
  return Effect.runPromise(
    Stream.runCollect(
      Stream.take(
        bus.subscribe({
          surface: "session",
          name: { exact: "session:channel:elicitation" },
        }) as Stream.Stream<EnvelopeWithMetadata, unknown, never>,
        1,
      ),
    ),
  ).then((chunk) => {
    const id = Chunk.toReadonlyArray(chunk)[0]?.metadata?.correlationId;
    if (typeof id !== "string") throw new Error("expected an elicitation correlationId");
    return id;
  });
}

/** The JSON-RPC methods a body carries, so a test can tell which revision the client spoke. */
function methodsOf(body: unknown): string[] {
  if (typeof body !== "string") return [];
  const parsed: unknown = JSON.parse(body);
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((message: unknown) =>
    typeof message === "object" &&
    message !== null &&
    "method" in message &&
    typeof message.method === "string"
      ? [message.method]
      : [],
  );
}

async function mkSession(bus: LocalEventBus) {
  const handler = modernServer();
  const sent: string[] = [];
  const transport = new StreamableHTTPClientTransport(new URL("http://modern.test/mcp"), {
    fetch: (url, init) => {
      sent.push(...methodsOf(init?.body));
      return handler.fetch(new Request(url, init));
    },
  });
  const app = await createApp(React.createElement(Agent), {
    modelExecutor: await mkExecutor(),
    bus,
    journal: new MemoryJournal(),
    inbox: new LocalInbox(),
    extensions: [withMCP({ servers: [{ serverId: "modern", transport, auth: new NoneAuth() }] })],
  });
  const session = await app.createSession();
  return { app, session, sent };
}

describe("a 2026-07-28 server", () => {
  it("answers an input_required result through the session's elicitation and retries", async () => {
    const bus = new LocalEventBus();
    const { app, session, sent } = await mkSession(bus);

    const asked = nextElicitation(bus);
    const dispatched = session.tools.dispatch("modern__greet", {});
    await session.elicitation.respond({
      correlationId: await asked,
      outcome: "accepted",
      value: { name: "Ada" },
    });

    const content = await dispatched;
    expect((content[0] as { text: string }).text).toBe("Hello, Ada");
    // The 2026 revision, not the stateless 2025 fallback the handler also serves.
    expect(sent).toContain("server/discover");
    expect(sent).not.toContain("initialize");
    expect(sent.filter((method) => method === "tools/call")).toHaveLength(2);

    await session.end();
    await app.closeApp();
  });

  it("follows a task to its result, answering the input it asks for on the way", async () => {
    const bus = new LocalEventBus();
    const { app, session, sent } = await mkSession(bus);

    const asked = nextElicitation(bus);
    const dispatched = session.tools.dispatch("modern__survey", {});
    await session.elicitation.respond({
      correlationId: await asked,
      outcome: "accepted",
      value: { name: "Grace" },
    });

    const content = await dispatched;
    expect((content[0] as { text: string }).text).toBe("Surveyed for Grace");
    expect(sent).toEqual(expect.arrayContaining(["tasks/get", "tasks/update"]));

    await session.end();
    await app.closeApp();
  });

  it("stops polling a task when the session ends", async () => {
    const bus = new LocalEventBus();
    const { app, session, sent } = await mkSession(bus);

    const dispatched = session.tools
      .dispatch("modern__forever", {})
      .catch((cause: unknown) => cause);
    await vi.waitFor(() => expect(sent).toContain("tasks/get"));

    await session.end();
    await app.closeApp();
    await dispatched;

    const polls = sent.filter((method) => method === "tasks/get").length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent.filter((method) => method === "tasks/get")).toHaveLength(polls);
  });
});
