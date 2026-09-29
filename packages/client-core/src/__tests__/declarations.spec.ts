import { describe, expect, it } from "vitest";
import {
  WIRE_PROTOCOL_VERSION,
  type ClientState,
  type ClientTransport,
  type ProgressStream,
  type SubscriptionStream,
  type WireMethod,
} from "@agentick/spec";
import { waitFor } from "@agentick/utils/testing";

import { createClient } from "../client.js";

function reconnectableTransport() {
  let state: ClientState = "idle";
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
      if (method === "initialize") {
        return {
          protocolVersion: WIRE_PROTOCOL_VERSION,
          capabilities: {},
          serverInfo: { name: "fake", version: "0" },
        };
      }
      if (method === "_extensions/list") return { extensions: [] };
      return {};
    }) as ClientTransport["request"],
    subscribe: (): SubscriptionStream => {
      throw new Error("unused");
    },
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
  return { transport, bounce };
}

describe("client.declarations", () => {
  it("declarations replay after every handshake and stop after unsubscribe", async () => {
    const { transport, bounce } = reconnectableTransport();
    const client = await createClient({ transport });
    const sent: string[] = [];

    const off = client.declarations.declare("tools", async () => {
      sent.push("tools");
    });
    expect(sent).toEqual([]);

    await client.connect();
    await waitFor(() => sent.length === 1);

    bounce();
    await waitFor(() => sent.length === 2);

    off();
    bounce();
    await client.whenReady();
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toEqual(["tools", "tools"]);
  });

  it("runs now when the client is already ready", async () => {
    const { transport } = reconnectableTransport();
    const client = await createClient({ transport });
    await client.connect();
    const sent: string[] = [];

    client.declarations.declare("tools", async () => {
      sent.push("tools");
    });

    await waitFor(() => sent.length === 1);
  });

  it("replays in registration order, a replaced key keeping its position", async () => {
    const { transport, bounce } = reconnectableTransport();
    const client = await createClient({ transport });
    await client.connect();
    const sent: string[] = [];
    const record = (label: string) => async (): Promise<void> => {
      await new Promise((r) => setTimeout(r, label === "open" ? 5 : 0));
      sent.push(label);
    };

    client.declarations.declare("open", record("open"));
    client.declarations.declare("tools", record("tools-v1"));
    client.declarations.declare("tools", record("tools-v2"));
    client.declarations.declare("sitemap", record("sitemap"));
    await waitFor(() => sent.length === 3);
    expect(sent).toEqual(["open", "tools-v2", "sitemap"]);
    sent.length = 0;

    bounce();

    await waitFor(() => sent.length === 3);
    expect(sent).toEqual(["open", "tools-v2", "sitemap"]);
  });

  it("a failing declaration is reported and does not stop the ones after it", async () => {
    const { transport, bounce } = reconnectableTransport();
    const client = await createClient({ transport });
    await client.connect();
    const failures: unknown[] = [];
    const sent: string[] = [];

    client.declarations.declare(
      "broken",
      async () => {
        throw new Error("refused");
      },
      (error) => failures.push(error),
    );
    client.declarations.declare("tools", async () => {
      sent.push("tools");
    });
    await waitFor(() => sent.length === 1);

    bounce();

    await waitFor(() => sent.length === 2);
    expect(failures).toHaveLength(2);
  });
});
