import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket as WsLib } from "ws";
import { createGateway } from "@agentick/gateway";
import { createClient } from "@agentick/client-core";
import { waitFor } from "@agentick/utils/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { websocket } from "../client/index.js";
import type { WebSocketTransportOptions } from "../client/transport.js";
import { websocketServer } from "../server/index.js";

describe("WebSocket transport — url per dial", () => {
  let gateway: Awaited<ReturnType<typeof createGateway>>;
  let server: ReturnType<typeof websocketServer>;
  let httpServer: ReturnType<typeof createServer>;
  let port = 0;
  const sockets: WsLib[] = [];

  class RecordingWebSocket extends WsLib {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
    }
  }
  const ctor = RecordingWebSocket as unknown as WebSocketTransportOptions["WebSocket"];

  beforeEach(async () => {
    sockets.length = 0;
    gateway = await createGateway();
    httpServer = createServer();
    server = websocketServer({ httpServer, gateway });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    port = (httpServer.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await server.close();
    await new Promise<void>((resolve, reject) =>
      httpServer.close((err) => (err ? reject(err) : resolve())),
    );
    await gateway.close();
  });

  it("each dial reads the url anew", async () => {
    let dials = 0;
    const client = await createClient({
      transport: websocket({
        url: async () => `ws://127.0.0.1:${port}/?token=t${++dials}`,
        WebSocket: ctor,
        reconnect: { initialDelayMs: 10, maxDelayMs: 20 },
      }),
    });
    await client.connect();
    sockets[0]!.terminate();
    await waitFor(() => sockets.length === 2 && client.state === "open", { timeoutMs: 3000 });
    expect(sockets.map((socket) => new URL(socket.url).searchParams.get("token"))).toEqual([
      "t1",
      "t2",
    ]);
    await client.close();
  });

  it("a url function that throws re-arms the backoff", async () => {
    let calls = 0;
    const client = await createClient({
      transport: websocket({
        url: () => {
          if (++calls <= 2) throw new Error("token endpoint down");
          return `ws://127.0.0.1:${port}`;
        },
        WebSocket: ctor,
        reconnect: { initialDelayMs: 10, maxDelayMs: 20 },
      }),
    });
    await expect(client.connect()).rejects.toThrow("url function failed");
    await waitFor(() => client.state === "open", { timeoutMs: 3000 });
    expect(calls).toBe(3);
    expect(sockets).toHaveLength(1);
    await client.close();
  });
});
