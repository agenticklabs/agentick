/** `drain` — a server on its way out hands its clients on a few at a time. */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createGateway } from "@agentick/gateway";
import { defineWireExtension, type ServerTransport } from "@agentick/spec";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { AGENTICK_SUBPROTOCOL } from "../shared/codec.js";
import { webSocketServerTransport } from "../server/index.js";

declare global {
  namespace Agentick {
    interface WireMethods {
      "slow/answer": { params: { ms: number }; result: { ok: boolean } };
    }
  }
}

const slow = defineWireExtension({
  name: "@test/slow",
  namespace: "slow",
  methods: {
    "slow/answer": async ({ ms }) => {
      await sleep(ms);
      return { ok: true };
    },
  },
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolves with the reply, or undefined when the wire closed before it came. */
function ask(ws: WebSocket, id: number, method: string, params: object = {}): Promise<unknown> {
  const reply = new Promise((resolve) => {
    ws.on("message", (data) => {
      const frame = JSON.parse(String(data)) as { id?: number; result?: unknown };
      if (frame.id === id) resolve(frame.result);
    });
    ws.on("close", () => resolve(undefined));
  });
  ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return reply;
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Peer {
  readonly ws: WebSocket;
  readonly closed: Promise<{ code: number; at: number }>;
}

async function serve(): Promise<{ transport: ServerTransport; connect: () => Promise<Peer> }> {
  const httpServer: Server = createServer();
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => httpServer.close());
  const transport = webSocketServerTransport({ httpServer });
  const gateway = await createGateway({ transports: [transport], wireExtensions: [slow] });
  await gateway.listen();
  cleanups.push(() => gateway.close());
  const url = `ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  return {
    transport,
    connect: async () => {
      const ws = new WebSocket(url, [AGENTICK_SUBPROTOCOL]);
      const closed = new Promise<{ code: number; at: number }>((resolve) =>
        ws.on("close", (code) => resolve({ code, at: performance.now() })),
      );
      await new Promise<void>((resolve, reject) => ws.on("open", resolve).on("error", reject));
      await ask(ws, 0, "ping");
      return { ws, closed };
    },
  };
}

describe("webSocketServerTransport — drain", () => {
  it("closes connections one after another across the window, asking each to come back", async () => {
    const { transport, connect } = await serve();
    const peers = await Promise.all(Array.from({ length: 5 }, connect));
    const startedAt = performance.now();

    await transport.drain!({ overMs: 500 });
    const closes = await Promise.all(peers.map((peer) => peer.closed));

    expect(closes.map((c) => c.code)).toEqual([1012, 1012, 1012, 1012, 1012]);
    const at = closes.map((c) => c.at - startedAt).sort((a, b) => a - b);
    expect(at[4]! - at[0]!).toBeGreaterThan(250);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThan(30);
  });

  it("lets a connection have the reply it is waiting for before it goes", async () => {
    const { transport, connect } = await serve();
    const waiting = await connect();
    const idle = await connect();
    const reply = ask(waiting.ws, 1, "slow/answer", { ms: 200 });
    await sleep(20);

    await transport.drain!({ overMs: 2_000 });

    expect(await reply).toEqual({ ok: true });
    expect((await idle.closed).at).toBeLessThan((await waiting.closed).at);
  });

  it("stops at the end of the window and leaves a reply that is still coming to close()", async () => {
    const { transport, connect } = await serve();
    const waiting = await connect();
    void ask(waiting.ws, 1, "slow/answer", { ms: 1_000 });
    await sleep(20);
    const startedAt = performance.now();

    await transport.drain!({ overMs: 200 });

    expect(performance.now() - startedAt).toBeLessThan(500);
    expect(waiting.ws.readyState).toBe(WebSocket.OPEN);
    await transport.close();
    expect((await waiting.closed).code).toBe(1006);
  });

  it("still takes connections, and keeps the ones that arrive meanwhile", async () => {
    const { transport, connect } = await serve();
    const before = await connect();
    const draining = transport.drain!({ overMs: 300 });
    await before.closed;

    const back = await connect();
    await draining;

    expect(await ask(back.ws, 1, "ping")).toEqual({});
  });

  it.each([2, "40%"] as const)("closes %s of five at a time", async (batch) => {
    const { transport, connect } = await serve();
    const peers = await Promise.all(Array.from({ length: 5 }, connect));
    const startedAt = performance.now();

    await transport.drain!({ overMs: 600, batch });
    const closes = await Promise.all(peers.map((peer) => peer.closed));

    // Three batches, 200ms apart: 2, 2, 1.
    const step = closes.map((c) => Math.round((c.at - startedAt) / 200)).sort();
    expect(step).toEqual([0, 0, 1, 1, 2]);
  });

  it("does not wait for replies when told not to", async () => {
    const { transport, connect } = await serve();
    const waiting = await connect();
    const reply = ask(waiting.ws, 1, "slow/answer", { ms: 1_000 });
    await sleep(20);

    await transport.drain!({ overMs: 200, waitForReplies: false });

    expect((await waiting.closed).code).toBe(1012);
    expect(await reply).toBeUndefined();
  });

  it("stops where it is when the signal aborts", async () => {
    const { transport, connect } = await serve();
    const peers = await Promise.all(Array.from({ length: 4 }, connect));
    const abort = new AbortController();
    const draining = transport.drain!({ overMs: 4_000, signal: abort.signal });
    await Promise.race(peers.map((peer) => peer.closed));

    abort.abort();
    await draining;

    expect(peers.filter((peer) => peer.ws.readyState === WebSocket.OPEN)).toHaveLength(3);
  });

  it("cuts a connection that fails to close, and carries on with the rest", async () => {
    const { transport, connect } = await serve();
    const peers = await Promise.all(Array.from({ length: 3 }, connect));
    const close = vi.spyOn(WebSocket.prototype, "close").mockImplementationOnce(() => {
      throw new Error("broken socket");
    });
    cleanups.push(() => close.mockRestore());

    await transport.drain!({ overMs: 150 });

    const codes = (await Promise.all(peers.map((peer) => peer.closed))).map((c) => c.code);
    expect(codes.sort()).toEqual([1006, 1012, 1012]);
  });

  it("refuses a batch that would never close anything", async () => {
    const { transport, connect } = await serve();
    await connect();
    await expect(transport.drain!({ overMs: 100, batch: 0 })).rejects.toThrow(RangeError);
  });
});
