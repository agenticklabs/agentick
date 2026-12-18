/**
 * Which protocol revision the server speaks to a client that can speak both.
 *
 * The harness drives the SDK's low-level `Server` over its own transports, and a
 * 2025-era `initialize` handshake binds that instance to the legacy revision. A
 * client negotiating in `auto` mode probes `server/discover` first; this asserts it
 * falls back to `initialize` and that the whole session then works the 2025 way —
 * tools listed and called, and an elicitation answered as a server→client request.
 */

import { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { LocalEventBus, LocalInbox, MemoryJournal, generateId } from "@agentick/runtime";
import type { ToolDeclaration } from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import { inMemoryServerTransport, McpServerHarness, type ToolHandlerResolver } from "../index.js";

const ask: ToolDeclaration = {
  id: "ask",
  name: "ask",
  description: "asks the caller's name",
  inputSchema: jsonSchema({ type: "object", properties: {} }),
  exposure: ["model"],
  handlerRef: "handler:ask",
};

describe("protocol era", () => {
  it("serves an auto-negotiating client the 2025 revision, elicitation included", async () => {
    const transport = inMemoryServerTransport();
    const resolveHandler: ToolHandlerResolver = (ref) =>
      ref === "handler:ask"
        ? async (_input, ctx) => {
            const name = await ctx.elicit!.text("What is your name?");
            return { kind: "inline", content: [blocks.text(`hello ${name}`)] };
          }
        : null;
    const harness = new McpServerHarness(
      `srv:${generateId()}`,
      new MemoryJournal({ capacity: 1024 }),
      new LocalEventBus(),
      new LocalInbox(),
      {
        name: "era-srv",
        transports: [transport],
        tools: { registry: [ask], resolveHandler },
        serverInfo: { name: "test", version: "0.0.0" },
      },
    );
    await harness.ready;
    await harness.start();

    const client = new Client(
      { name: "auto-client", version: "0.0.0" },
      {
        capabilities: { elicitation: { form: {} } },
        versionNegotiation: { mode: "auto", probe: { timeoutMs: 2_000 } },
      },
    );
    const asked: string[] = [];
    client.setRequestHandler("elicitation/create", async (request) => {
      asked.push(request.params.message);
      return { action: "accept", content: { value: "Ada" } };
    });
    await client.connect(await transport.connect());

    expect(client.getProtocolEra()).toBe("legacy");
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["ask"]);
    const result = await client.callTool({ name: "ask", arguments: {} });
    expect(result.content).toEqual([{ type: "text", text: "hello Ada" }]);
    expect(asked).toEqual(["What is your name?"]);

    await client.close();
    await harness.close();
  });
});
