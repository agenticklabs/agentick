/**
 * A server that cannot connect when the session installs — its transport factory throws,
 * because the user has not signed in yet — must neither take the session's other servers
 * down with it nor stay toolless once it can connect. Discovery follows the harness into
 * `connected`, whenever that happens, and `reconnect()` builds a fresh transport from the
 * factory so credentials that appeared since are used.
 */

import React from "react";
import { describe, expect, it } from "vitest";

import { createApp } from "@agentick/app/react";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { McpCredentialsRequiredError } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { InMemoryMcpTransport, NoneAuth, withMCP } from "../index.js";
import type { McpClientHarness } from "../client/harness.js";
import type { TransportFactoryDeps } from "../integration/transport-factory.js";

const Agent = (): React.ReactElement => React.createElement("message", { role: "user" }, "hello");

async function mkExecutor(): Promise<FakeLanguageModelExecutor> {
  const exec = new FakeLanguageModelExecutor(
    "late-connect-exec",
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

/** A fresh one-tool server per connection, as a remote server is to each new transport. */
async function connectTo(tool: string): Promise<Transport> {
  const [client, server] = InMemoryMcpTransport.createLinkedPair();
  const s = new Server({ name: tool, version: "1.0.0" }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: tool,
        description: tool,
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      },
    ],
  }));
  s.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [blocks.text(`${tool} ok`)],
  }));
  await s.connect(server);
  return client;
}

/** A server the user may or may not have signed in to yet. */
function signInGated() {
  const state = { signedIn: false, builds: [] as boolean[] };
  const factory = async (deps: TransportFactoryDeps): Promise<Transport> => {
    state.builds.push(deps.interactive);
    if (!state.signedIn)
      throw new McpCredentialsRequiredError({ serverId: deps.serverId, kind: "missing" });
    return connectTo("events");
  };
  return { state, factory };
}

async function mkSession(lateTransport: (deps: TransportFactoryDeps) => Promise<Transport>) {
  const app = await createApp(React.createElement(Agent), {
    modelExecutor: await mkExecutor(),
    extensions: [
      withMCP({
        servers: [
          { serverId: "ready", transport: await connectTo("ping"), auth: new NoneAuth() },
          { serverId: "late", transport: lateTransport, auth: new NoneAuth() },
        ],
      }),
    ],
  });
  const session = await app.createSession();
  const bridges = (
    session as unknown as {
      readonly bridges: { readonly mcp?: { client(id: string): McpClientHarness | undefined } };
    }
  ).bridges;
  const late = bridges.mcp?.client("late");
  if (!late) throw new Error("expected the late server to have a harness");
  const toolNames = async () =>
    (await session.tools.list())
      .map((t) => t.name)
      .filter((n) => n.includes("__"))
      .sort();
  return { app, session, late, toolNames };
}

describe("withMCP — a server that connects after install", () => {
  it("a factory refused for missing credentials leaves the other servers mounted", async () => {
    const { factory } = signInGated();
    const { app, session, late, toolNames } = await mkSession(factory);

    expect(late.status).toEqual({ kind: "credentials-missing" });
    expect(await toolNames()).toEqual(["ready__ping"]);
    expect(await session.tools.dispatch("ready__ping", {})).toEqual([blocks.text("ping ok")]);
    await app.closeApp();
  });

  it("any other factory failure is the server's error, with its reason", async () => {
    const { app, late, toolNames } = await mkSession(async () => {
      throw new Error("no catalog entry for late");
    });

    expect(late.status).toEqual({ kind: "error", reason: "no catalog entry for late" });
    expect(await toolNames()).toEqual(["ready__ping"]);
    await app.closeApp();
  });

  it("reconnect() after sign-in rebuilds the transport and surfaces the tools", async () => {
    const { state, factory } = signInGated();
    const { app, session, late, toolNames } = await mkSession(factory);

    state.signedIn = true;
    await late.reconnect();

    expect(late.status).toEqual({ kind: "connected" });
    expect(state.builds).toEqual([false, false]);
    await expect.poll(toolNames).toEqual(["late__events", "ready__ping"]);
    expect(await session.tools.dispatch("late__events", {})).toEqual([blocks.text("events ok")]);
    await app.closeApp();
  });

  it("reauthenticate() rebuilds interactively and surfaces the tools", async () => {
    const { state, factory } = signInGated();
    const { app, late, toolNames } = await mkSession(factory);

    state.signedIn = true;
    await late.reauthenticate();

    expect(state.builds).toEqual([false, true]);
    await expect.poll(toolNames).toEqual(["late__events", "ready__ping"]);
    await app.closeApp();
  });

  it("connecting again re-registers once, never twice", async () => {
    const { state, factory } = signInGated();
    state.signedIn = true;
    const { app, session, late, toolNames } = await mkSession(factory);
    expect(await toolNames()).toEqual(["late__events", "ready__ping"]);

    await late.reconnect();
    await late.reconnect();

    await expect.poll(toolNames).toEqual(["late__events", "ready__ping"]);
    expect(await session.tools.dispatch("late__events", {})).toEqual([blocks.text("events ok")]);
    await app.closeApp();
  });

  it("a server connected at install has its tools before the session starts", async () => {
    const { state, factory } = signInGated();
    state.signedIn = true;
    const { app, toolNames } = await mkSession(factory);

    expect(await toolNames()).toEqual(["late__events", "ready__ping"]);
    await app.closeApp();
  });
});
