import { Fragment } from "react";
import { describe, expect, it } from "vitest";

import { createApp } from "@agentick/app";
import { createApp as createReactApp } from "@agentick/app/react";
import { createRenderPass, system } from "@agentick/compiler";
import { Project, System } from "@agentick/compiler-react";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import type { HookBridges, ReconcileDiagnostic } from "@agentick/spec";

import { McpServers as McpServersNode, mcpServerLine, mcpServers } from "../../index.js";
import { McpServerLine, McpServers } from "../index.js";
import { connectedMcp, modelExecutor, modelInput } from "./model-input.js";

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
    expect(text).toContain("- kfy [connected] — acme v0.0.4 — capabilities: tools");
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

    const agentickJsx = await modelInput((options) =>
      createApp(
        () =>
          McpServersNode({
            title: "Servers",
            children: ({ servers }) => servers.map((server) => `${mcpServerLine(server)}\n`),
          }),
        options as never,
      ),
    );

    expect(fn).toEqual(react);
    expect(agentickJsx).toEqual(fn);
    expect(JSON.stringify(fn)).not.toContain("server instructions");
  });
});

describe("an unplaced MCP server", () => {
  async function unplacedKeys(
    make: (options: {
      modelExecutor: FakeLanguageModelExecutor;
      extensions: unknown[];
      onDiagnostic: (diagnostic: ReconcileDiagnostic) => void;
    }) => Promise<{
      createSession(): Promise<{
        send(input: unknown): Promise<{ result: Promise<unknown> }>;
      }>;
      closeApp(): Promise<void>;
    }>,
  ) {
    const delivered: ReconcileDiagnostic[] = [];
    const { server, extension } = await connectedMcp();
    const app = await make({
      modelExecutor: await modelExecutor(),
      extensions: [extension],
      onDiagnostic: (diagnostic) => delivered.push(diagnostic),
    });
    const session = await app.createSession();
    const handle = await session.send({ messages: [{ role: "user", content: "hi" }] });
    await handle.result;
    await app.closeApp();
    await server.close();
    return delivered
      .filter((d) => d.code === "UNPLACED_CONTENT" && d.metadata?.key !== "timeline")
      .map((d) => d.metadata?.key);
  }

  it("logs UNPLACED_CONTENT under mcpServers in both compilers", async () => {
    expect(
      await unplacedKeys((options) => createApp(() => [system("sys")], options as never)),
    ).toEqual(["mcpServers"]);
    expect(
      await unplacedKeys((options) => createReactApp(<System>sys</System>, options as never)),
    ).toEqual(["mcpServers"]);
  });

  it("stays silent when placed with a render that returns null", async () => {
    expect(
      await unplacedKeys((options) =>
        createApp(() => [system("sys"), mcpServers({ render: () => null })], options as never),
      ),
    ).toEqual([]);
    expect(
      await unplacedKeys((options) =>
        createReactApp(
          <>
            <System>sys</System>
            <McpServers>{() => null}</McpServers>
          </>,
          options as never,
        ),
      ),
    ).toEqual([]);
  });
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
    expect(mcp?.placement.unplaced(createRenderPass())).toMatchObject({ count: 1 });
    await app.closeApp();
    await server.close();
  });
});
