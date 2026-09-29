import { describe, expect, it } from "vitest";
import {
  WIRE_PROTOCOL_VERSION,
  jsonSchema,
  type ClientState,
  type ClientTransport,
  type ProgressStream,
  type SubscriptionStream,
  type WireMethod,
} from "@agentick/spec";
import { createClient } from "@agentick/client-core";
import { waitFor } from "@agentick/utils/testing";

import "../index.js";
import { createClientTool } from "../create-tool.js";

function reconnectableTransport() {
  let state: ClientState = "idle";
  const methods: string[] = [];
  const listeners = new Set<(s: ClientState) => void>();
  const notify = (s: ClientState): void => {
    state = s;
    for (const l of listeners) l(s);
  };
  const transport: ClientTransport = {
    id: "fake",
    capabilities: {
      bidirectional: true,
      streamingRequest: true,
      reconnectable: true,
      binaryFrames: false,
      media: false,
    },
    get state() {
      return state;
    },
    async connect() {
      notify("connecting");
      notify("open");
    },
    async close() {
      notify("closed");
    },
    request: (async (method: WireMethod) => {
      methods.push(method);
      if (method === "initialize") {
        return {
          protocolVersion: WIRE_PROTOCOL_VERSION,
          capabilities: {},
          serverInfo: { name: "fake", version: "0" },
        };
      }
      if (method === "_extensions/list") return { extensions: [] };
      if (method === "session/set_client_tools") return { count: 1 };
      return {};
    }) as ClientTransport["request"],
    subscribe: (): SubscriptionStream => ({
      subscriptionId: "sub-1",
      opened: Promise.resolve(),
      close: async () => {},
      async *[Symbol.asyncIterator]() {
        /* no frames */
      },
    }),
    progress: (): ProgressStream => {
      throw new Error("unused");
    },
    onStateChange(h) {
      listeners.add(h);
      return () => listeners.delete(h);
    },
  };
  const bounce = (): void => {
    notify("reconnecting");
    notify("open");
  };
  const declared = (): number => methods.filter((m) => m === "session/set_client_tools").length;
  return { transport, bounce, declared };
}

const probe = createClientTool({
  name: "probe",
  description: "d",
  inputSchema: jsonSchema({ type: "object" }),
  handler: async () => "ok",
});

describe("session.clientToolCalls.use — declarations", () => {
  it("use() re-declares the tool set after a reconnect handshake, and stops once released", async () => {
    const { transport, bounce, declared } = reconnectableTransport();
    const client = await createClient({ transport });
    await client.connect();

    const release = await client.session("s1").clientToolCalls.use([probe] as never);
    expect(declared()).toBe(1);

    bounce();
    await waitFor(() => declared() === 2);

    release();
    bounce();
    await client.whenReady();
    await new Promise((r) => setTimeout(r, 10));
    expect(declared()).toBe(2);
  });
});
