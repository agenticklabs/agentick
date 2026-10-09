/**
 * A crossing authenticates the credential its own message carries, not the one the
 * connection opened with — so a client that rotates its token mid-session keeps working,
 * over HTTP and over the in-process door alike.
 */

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, describe, expect, it } from "vitest";
import { LocalEventBus, LocalInbox, MemoryJournal, generateId } from "@agentick/runtime";
import type { ContentBlock, ToolDeclaration } from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import {
  bearerTokenAuth,
  httpTransport,
  inMemoryServerTransport,
  McpServerHarness,
  type ServerTransport,
  type ToolHandlerResolver,
} from "../../index.js";
import { McpClientHarness, NoneAuth } from "../../../index.js";

const pingTool: ToolDeclaration = {
  id: "ping",
  name: "ping",
  description: "pong",
  inputSchema: jsonSchema({ type: "object", properties: {} }),
  exposure: ["model"],
  handlerRef: "handler:ping",
};

const pingHandlers: ToolHandlerResolver = (ref) =>
  ref === "handler:ping"
    ? async () => ({ kind: "inline", content: [blocks.text("pong")] as ContentBlock[] })
    : null;

/** A credential that can be rotated: the server accepts only the current one, as an expired token stops verifying. */
function rotatingCredential() {
  let generation = 0;
  return {
    current: () => `token-${generation}`,
    rotate: () => {
      generation++;
    },
    verify: async (token: string) => (token === `token-${generation}` ? { id: "alice" } : null),
  };
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

async function serve(
  transport: ServerTransport,
  verify: (token: string) => Promise<{ id: string } | null>,
) {
  const harness = new McpServerHarness(
    `srv:${generateId()}`,
    new MemoryJournal({ capacity: 1024 }),
    new LocalEventBus(),
    new LocalInbox(),
    {
      name: "rotating-credentials",
      transports: [transport],
      tools: { registry: [pingTool], resolveHandler: pingHandlers },
      auth: { authenticator: bearerTokenAuth({ verify }) },
      serverInfo: { name: "rotating-credentials", version: "0.0.0" },
    },
  );
  await harness.ready;
  await harness.start();
  closers.push(() => harness.close());
  return harness;
}

async function connectClient(transport: Transport): Promise<McpClientHarness> {
  const client = new McpClientHarness(
    `client:${generateId()}`,
    new MemoryJournal({ capacity: 1024 }),
    new LocalEventBus(),
    new LocalInbox(),
    { serverId: "rotating", transport, auth: new NoneAuth() },
  );
  await client.ready;
  await client.connect();
  closers.push(() => client.close());
  return client;
}

describe("a crossing authenticates its own message's credential", () => {
  it("over HTTP, after the client rotates its token", async () => {
    const credential = rotatingCredential();
    const http = httpTransport({ port: 0 });
    closers.push(() => http.close());
    await serve(http, credential.verify);
    const port = http.address()!.port;

    const client = await connectClient(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        fetch: (url, init) => {
          const headers = new Headers(init?.headers);
          headers.set("Authorization", `Bearer ${credential.current()}`);
          return fetch(url, { ...init, headers });
        },
      }),
    );

    await client.callTool("ping", {});
    credential.rotate();

    const result = await client.callTool("ping", {});
    expect(result.isError).toBeFalsy();
  });

  it("over the in-process door, when its headers are a live source", async () => {
    const credential = rotatingCredential();
    const door = inMemoryServerTransport();
    await serve(door, credential.verify);

    const client = await connectClient(
      await door.connect({ headers: () => ({ authorization: `Bearer ${credential.current()}` }) }),
    );

    await client.callTool("ping", {});
    credential.rotate();

    const result = await client.callTool("ping", {});
    expect(result.isError).toBeFalsy();
  });
});
