import { describe, expect, it } from "vitest";
import { setup } from "../../__conformance__/fixtures.ts";
import { finish } from "../../model/scripted.ts";

describe("channels — scoped by session address", () => {
  it("a subscriber on host/session:a's node never sees host/session:b's publish; the host node sees both", async () => {
    const { host } = await setup({ turns: [[finish()]] });
    const a = await host.hydrate("a");
    const b = await host.hydrate("b");
    expect([a.scope.address, b.scope.address]).toEqual(["host/session:a", "host/session:b"]);
    const seen = { a: [] as unknown[], b: [] as unknown[], host: [] as unknown[] };
    a.scope.bus.subscribe("channel:status", (payload) => seen.a.push(payload));
    b.scope.bus.subscribe("channel:status", (payload) => seen.b.push(payload));
    host.scope.bus.subscribe("channel:status", (payload) => seen.host.push(payload));
    a.scope.ctx.bus.publish("channel:status", "from a");
    b.scope.ctx.bus.publish("channel:status", "from b");
    expect(seen).toEqual({ a: ["from a"], b: ["from b"], host: ["from a", "from b"] });
  });

  it("a session's subscriber does not see the host's own publishes", async () => {
    const { host, session } = await setup({ turns: [[finish()]] });
    const seen: unknown[] = [];
    session.scope.bus.subscribe("channel:status", (payload) => seen.push(payload));
    host.scope.ctx.bus.publish("channel:status", "host-wide");
    expect(seen).toEqual([]);
  });

  it("inbox addresses are paths: host, host/connectors, host/session:<id>", async () => {
    const { host, session } = await setup({ turns: [[finish()]] });
    expect([host.scope.address, host.connectors.scope.address, session.scope.address]).toEqual([
      "host",
      "host/connectors",
      "host/session:s1",
    ]);
  });
});
