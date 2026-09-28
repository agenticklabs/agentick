import { Fragment } from "react";
import { describe, expect, it } from "vitest";

import { createApp } from "@agentick/app";
import { createApp as createReactApp } from "@agentick/app/react";
import { system } from "@agentick/compiler";
import { Project, System } from "@agentick/compiler-react";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type { HookBridges } from "@agentick/spec";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { InMemoryMcpTransport, mcpServerLine, mcpServers, NoneAuth, withMCP } from "../../index.js";
import { McpServerLine, McpServers } from "../index.js";

async function connectedMcp() {
  const [clientTransport, serverTransport] = InMemoryMcpTransport.createLinkedPair();
  const server = new Server(
    {
      name: "knowify",
      version: "0.0.4",
    },
    {
      capabilities: { tools: {} },
      instructions: "# Usage\n\nAlways read knowify://me before answering.",
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  await server.connect(serverTransport);
  return {
    server,
    extension: withMCP({
      servers: [
        {
          serverId: "kfy",
          transport: clientTransport,
          auth: new NoneAuth(),
        },
      ],
    }),
  };
}

async function modelExecutor() {
  const executor = new FakeLanguageModelExecutor(
    "mcp-servers",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    { scripted: [] },
  );
  await executor.ready;
  return executor;
}

/** What the model would see from `root`, with the MCP server connected. */
async function modelInput(
  make: (options: { modelExecutor: FakeLanguageModelExecutor; extensions: unknown[] }) => Promise<{
    createSession(): Promise<{ dryRun(): Promise<{ input: unknown }> }>;
    closeApp(): Promise<void>;
  }>,
) {
  const { server, extension } = await connectedMcp();
  const app = await make({
    modelExecutor: await modelExecutor(),
    extensions: [extension],
  });
  const session = await app.createSession();
  const { input } = await session.dryRun();
  await app.closeApp();
  await server.close();
  return input;
}

describe("mcpServers() and <McpServers> with a connected server", () => {
  it("send the model the same input", async () => {
    const fn = await modelInput((options) =>
      createApp(() => [system("sys"), mcpServers()], options as never),
    );
    const react = await modelInput((options) =>
      createReactApp(
        <>
          <System>sys</System>
          <McpServers />
          <Project projectionKey="timeline" />
        </>,
        options as never,
      ),
    );

    expect(fn).toEqual(react);
    const text = JSON.stringify(fn);
    expect(text).toContain("- kfy [connected] — knowify v0.0.4 — capabilities: tools");
    expect(text).toContain("### kfy — server instructions");
    expect(text).toContain("#### Usage");
  });

  it("render callbacks over { servers } with the default line send the same input", async () => {
    const fn = await modelInput((options) =>
      createApp(
        () =>
          mcpServers({
            title: "Servers",
            render: ({ servers }) => servers.map((server) => `${mcpServerLine(server)}\n`),
          }),
        options as never,
      ),
    );
    const react = await modelInput((options) =>
      createReactApp(
        <>
          <McpServers title="Servers">
            {({ servers }) =>
              servers.map((server) => (
                <Fragment key={server.serverId}>
                  <McpServerLine server={server} />
                  {"\n"}
                </Fragment>
              ))
            }
          </McpServers>
          <Project projectionKey="timeline" />
        </>,
        options as never,
      ),
    );

    expect(fn).toEqual(react);
    expect(JSON.stringify(fn)).not.toContain("server instructions");
  });
});

// TODO(render-rule-step3): delete with the default projections.
it("mcpServers() places the same input the default projection appends", async () => {
  const placed = await modelInput((options) =>
    createApp(() => [system("sys"), mcpServers()], options as never),
  );
  const byDefault = await modelInput((options) =>
    createReactApp(
      <>
        <System>sys</System>
        <Project projectionKey="timeline" />
      </>,
      options as never,
    ),
  );

  expect(placed).toEqual(byDefault);
});

describe("the MCP bridge as a placement source", () => {
  it("counts connected servers under the mcpServers key", async () => {
    const { server, extension } = await connectedMcp();
    const app = await createApp(() => [], {
      modelExecutor: await modelExecutor(),
      extensions: [extension],
    } as never);
    const session = await app.createSession();
    const { mcp } = (session as unknown as { bridges: HookBridges }).bridges;

    expect(mcp?.placement.key).toBe("mcpServers");
    expect(mcp?.placement.unplaced()).toMatchObject({ count: 1 });
    await app.closeApp();
    await server.close();
  });
});
