import { createClient } from "@agentick/client-core";
import { fakeCompiler } from "@agentick/compiler/testing";
import { createGateway } from "@agentick/gateway";
import type { ClientReadiness, EventFrame } from "@agentick/spec";
import { waitFor } from "@agentick/utils/testing";
import { describe, expect, it } from "vitest";

import { droppableInProcessTransport } from "../index.js";

describe("droppableInProcessTransport", () => {
  it("drop() reconnects, re-handshakes, and an open subscription keeps receiving", async () => {
    const gateway = await createGateway();
    await gateway.listen();
    const transport = droppableInProcessTransport({ gateway });
    const client = await createClient({ transport });
    const states: string[] = [];
    const readiness: ClientReadiness[] = [];
    client.onStateChange((state) => states.push(typeof state === "string" ? state : state.kind));
    client.onReadinessChange((next) => readiness.push(next));
    await client.connect();

    const stream = client.transport.subscribe({ kind: "gateway" });
    await stream.opened;
    const names: string[] = [];
    void (async () => {
      for await (const frame of stream as AsyncIterable<EventFrame>)
        names.push(frame.envelope.name);
    })().catch(() => undefined);

    await gateway.createApp({ appId: "before", root: null, options: { compiler: fakeCompiler() } });
    await waitFor(() => names.length > 0, { description: "a frame before the drop" });

    await transport.drop();
    await waitFor(
      () => client.readiness === "ready" && readiness.filter((r) => r === "ready").length === 2,
      {
        description: "the re-handshake",
        timeoutMs: 2_000,
      },
    );
    expect(states).toEqual(expect.arrayContaining(["reconnecting", "open"]));
    expect(states.indexOf("reconnecting")).toBeLessThan(states.lastIndexOf("open"));

    const before = names.length;
    await gateway.createApp({ appId: "after", root: null, options: { compiler: fakeCompiler() } });
    await waitFor(() => names.length > before, {
      description: "a frame after the resubscribe",
      timeoutMs: 2_000,
    });

    await client.close();
    await gateway.close();
  });
});
