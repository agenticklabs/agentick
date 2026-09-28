import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { InMemoryMcpTransport, NoneAuth, withMCP } from "../../index.js";

export async function connectedMcp() {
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

export async function modelExecutor() {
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
export async function modelInput(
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
