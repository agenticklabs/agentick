/**
 * A session's MCP servers resolved for it: answered by the host when the session installs,
 * and again on `bridges.mcp.sync()`, which mounts what is new, unmounts what is gone (its
 * tools with it) and leaves what stayed alone.
 */

import React from "react";
import { describe, expect, it } from "vitest";

import { createApp } from "@agentick/app/react";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { SessionHarnessProtocol } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import {
  InMemoryMcpTransport,
  NoneAuth,
  withMCP,
  type McpServerConfig,
  type McpServerStore,
  type McpServersFor,
} from "../index.js";
import type { McpHookBridge } from "../bridge-types.js";

const Agent = (): React.ReactElement => React.createElement("message", { role: "user" }, "hello");

async function mkExecutor(): Promise<FakeLanguageModelExecutor> {
  const exec = new FakeLanguageModelExecutor(
    "dynamic-exec",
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

const server = (serverId: string, tool = serverId, revision?: string): McpServerConfig => ({
  serverId,
  transport: () => connectTo(tool),
  auth: new NoneAuth(),
  ...(revision !== undefined ? { revision } : {}),
});

/** A host store: an answer per owner, and the listeners it tells when an owner's answer changes. */
function hostStore(initial: Record<string, McpServerConfig[]>) {
  const answers = { ...initial };
  const listeners = new Map<string, Set<() => void>>();
  let failNext = false;
  const store: McpServerStore = {
    servers: (session) => {
      if (failNext) {
        failNext = false;
        throw new Error("store unavailable");
      }
      return answers[session.principal ?? ""] ?? [];
    },
    subscribe: (session, onChange) => {
      const owner = session.principal ?? "";
      const own = listeners.get(owner) ?? new Set();
      own.add(onChange);
      listeners.set(owner, own);
      return () => own.delete(onChange);
    },
  };
  return {
    store,
    set(owner: string, servers: McpServerConfig[]) {
      answers[owner] = servers;
      for (const listener of listeners.get(owner) ?? []) listener();
    },
    failNextRead: () => (failNext = true),
    listening: (owner: string) => listeners.get(owner)?.size ?? 0,
  };
}

async function appWith(servers: Parameters<typeof withMCP>[0]["servers"]) {
  return createApp(React.createElement(Agent), {
    modelExecutor: await mkExecutor(),
    extensions: [withMCP({ servers })],
  });
}

function mcpOf(session: unknown): McpHookBridge {
  const bridge = (session as { readonly bridges: { readonly mcp?: McpHookBridge } }).bridges.mcp;
  if (!bridge) throw new Error("expected the mcp bridge");
  return bridge;
}

const toolNames = async (session: SessionHarnessProtocol) =>
  (await session.tools.list())
    .map((t) => t.name)
    .filter((n) => n.includes("__"))
    .sort();

describe("withMCP — servers resolved per session", () => {
  it("asks the host for each session's servers, with its owner", async () => {
    const asked: McpServersFor[] = [];
    const app = await appWith((session) => {
      asked.push(session);
      return session.principal === "alice"
        ? [server("knowify"), server("calendar")]
        : [server("knowify")];
    });

    const alice = await app.createSession({ sessionId: "s-alice", principal: "alice" });
    const bob = await app.createSession({ sessionId: "s-bob", principal: "bob" });

    expect(asked).toEqual([
      { sessionId: "s-alice", principal: "alice" },
      { sessionId: "s-bob", principal: "bob" },
    ]);
    expect(await toolNames(alice)).toEqual(["calendar__calendar", "knowify__knowify"]);
    expect(await toolNames(bob)).toEqual(["knowify__knowify"]);
    await app.closeApp();
  });

  it("sync mounts what is new, unmounts what is gone, and leaves what stayed", async () => {
    let answer = [server("knowify"), server("calendar")];
    const app = await appWith(() => answer);
    const session = await app.createSession({ sessionId: "s-sync", principal: "alice" });
    const mcp = mcpOf(session);
    const knowify = mcp.client("knowify");
    const calendar = mcp.client("calendar");

    answer = [server("knowify"), server("gmail")];
    await mcp.sync();

    expect(mcp.client("knowify")).toBe(knowify);
    expect(mcp.client("calendar")).toBeUndefined();
    expect(calendar?.status.kind).toBe("disconnected");
    expect(mcp.clients.map((c) => c.serverInfo.serverId).sort()).toEqual(["gmail", "knowify"]);
    expect(await toolNames(session)).toEqual(["gmail__gmail", "knowify__knowify"]);
    expect(await session.tools.dispatch("gmail__gmail", {})).toEqual([blocks.text("gmail ok")]);
    await expect(session.tools.dispatch("calendar__calendar", {})).rejects.toBeDefined();
    await app.closeApp();
  });

  it("serializes overlapping syncs", async () => {
    let answer = [server("knowify")];
    const app = await appWith(() => answer);
    const session = await app.createSession({ sessionId: "s-race", principal: "alice" });
    const mcp = mcpOf(session);

    answer = [server("knowify"), server("calendar")];
    await Promise.all([mcp.sync(), mcp.sync(), mcp.sync()]);

    expect(mcp.clients.map((c) => c.serverInfo.serverId).sort()).toEqual(["calendar", "knowify"]);
    expect(await toolNames(session)).toEqual(["calendar__calendar", "knowify__knowify"]);
    await app.closeApp();
  });

  it("refuses an answer with two servers under one id", async () => {
    const app = await appWith(() => [server("knowify"), server("knowify")]);
    await expect(app.createSession({ sessionId: "s-dup" })).rejects.toThrow(
      /two servers share the id "knowify"/,
    );
    await app.closeApp();
  });

  it("a fixed list is the same every time, so a sync changes nothing", async () => {
    const app = await appWith([server("knowify")]);
    const session = await app.createSession({ sessionId: "s-fixed" });
    const mcp = mcpOf(session);
    const before = mcp.client("knowify");
    await mcp.sync();
    expect(mcp.client("knowify")).toBe(before);
    expect(await toolNames(session)).toEqual(["knowify__knowify"]);
    await app.closeApp();
  });

  it("closing the session unmounts every server", async () => {
    const app = await appWith(() => [server("knowify"), server("calendar")]);
    const session = await app.createSession({ sessionId: "s-close", principal: "alice" });
    const clients = mcpOf(session).clients;
    await session.end();
    expect(clients.map((c) => c.status.kind)).toEqual(["disconnected", "disconnected"]);
    await app.closeApp();
  });

  describe("a host store", () => {
    it("re-resolves when the store says an owner's answer changed, and only for that owner", async () => {
      const host = hostStore({ alice: [server("knowify")], bob: [server("knowify")] });
      const app = await appWith(host.store);
      const alice = await app.createSession({ sessionId: "s-a", principal: "alice" });
      const bob = await app.createSession({ sessionId: "s-b", principal: "bob" });

      host.set("alice", [server("knowify"), server("calendar")]);

      await waitFor(async () => (await toolNames(alice)).includes("calendar__calendar"), {
        timeoutMs: 1000,
        pollMs: 10,
      });
      expect(await toolNames(bob)).toEqual(["knowify__knowify"]);
      await app.closeApp();
    });

    it("remounts a server whose id stays but whose revision moves", async () => {
      const host = hostStore({ alice: [server("calendar", "calendar", "not-connected")] });
      const app = await appWith(host.store);
      const session = await app.createSession({ sessionId: "s-rev", principal: "alice" });
      const mcp = mcpOf(session);
      const before = mcp.client("calendar");

      host.set("alice", [server("calendar", "events", "connected:1")]);

      await waitFor(() => mcp.client("calendar") !== before, { timeoutMs: 1000, pollMs: 10 });
      expect(before?.status.kind).toBe("disconnected");
      await waitFor(async () => (await toolNames(session)).includes("calendar__events"), {
        timeoutMs: 1000,
        pollMs: 10,
      });
      expect(await toolNames(session)).toEqual(["calendar__events"]);
      await app.closeApp();
    });

    it("leaves a server alone when its revision is unchanged", async () => {
      const host = hostStore({ alice: [server("calendar", "calendar", "connected:1")] });
      const app = await appWith(host.store);
      const session = await app.createSession({ sessionId: "s-same", principal: "alice" });
      const mcp = mcpOf(session);
      const before = mcp.client("calendar");

      host.set("alice", [server("calendar", "calendar", "connected:1")]);
      await mcp.sync();

      expect(mcp.client("calendar")).toBe(before);
      await app.closeApp();
    });

    it("keeps the mounts when a re-read fails, and catches up on the next change", async () => {
      const host = hostStore({ alice: [server("knowify")] });
      const app = await appWith(host.store);
      const session = await app.createSession({ sessionId: "s-fail", principal: "alice" });

      host.failNextRead();
      host.set("alice", [server("knowify"), server("calendar")]);
      await new Promise((r) => setTimeout(r, 50));
      expect(await toolNames(session)).toEqual(["knowify__knowify"]);

      host.set("alice", [server("knowify"), server("calendar")]);
      await waitFor(async () => (await toolNames(session)).includes("calendar__calendar"), {
        timeoutMs: 1000,
        pollMs: 10,
      });
      await app.closeApp();
    });

    it("unsubscribes when the session closes", async () => {
      const host = hostStore({ alice: [server("knowify")] });
      const app = await appWith(host.store);
      const session = await app.createSession({ sessionId: "s-unsub", principal: "alice" });
      expect(host.listening("alice")).toBe(1);
      await session.end();
      expect(host.listening("alice")).toBe(0);
      await app.closeApp();
    });
  });
});
