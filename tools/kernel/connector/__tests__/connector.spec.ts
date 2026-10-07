import { describe, expect, it, vi } from "vitest";
import { echoTool, messagesOf, setup } from "../../__conformance__/fixtures.ts";
import { Session } from "../../host/host.ts";
import { call, finish, say } from "../../model/scripted.ts";
import { proceed, veto } from "../../runtime/outcome.ts";
import { tick } from "../../runtime/__tests__/fixtures.ts";
import type { Stores } from "../../stores/index.ts";
import { HandlerError } from "../../substrate/inbox.ts";
import {
  ConnectorExists,
  defineConnector,
  type ConnectorContext,
  type Outbound,
} from "../connector.ts";

const userEntries = async (stores: Stores) =>
  messagesOf(await stores.timeline.read("s1")).filter((m) => m.role === "user");

describe("connectors — one door", () => {
  it("one guard on Session.Receive vetoes a host send and a scheduled send alike", async () => {
    const { host, session, stores } = await setup({ turns: [[say("ok"), finish()]] });
    const seen: unknown[] = [];
    host.guard(Session.Receive, (input, ctx) => {
      seen.push(ctx.source);
      return input.messages.includes("forbidden") ? veto("not on this channel") : proceed;
    });
    await expect(session.send({ messages: "forbidden from host" })).rejects.toBeInstanceOf(
      HandlerError,
    );
    await host.scheduler.schedule({
      id: "later",
      dueAt: Date.now() + 5,
      sessionId: "s1",
      op: Session.Receive.name,
      input: { messages: "forbidden from the clock" },
    });
    await vi.waitFor(() => expect(seen).toEqual(["host", "scheduler"]));
    await tick(5);
    expect(await userEntries(stores)).toEqual([]);
  });

  it("a host send is stamped source host and a scheduled send source scheduler on the user entry", async () => {
    const { host, session, stores } = await setup({ turns: [[say("ok"), finish()]] });
    await (
      await session.send({ messages: "from host" })
    ).result;
    await host.scheduler.schedule({
      id: "later",
      dueAt: Date.now() + 5,
      sessionId: "s1",
      op: Session.Receive.name,
      input: { messages: "from the clock" },
    });
    await vi.waitFor(async () => expect(await userEntries(stores)).toHaveLength(2));
    expect((await userEntries(stores)).map((m) => m.metadata?.["source"])).toEqual([
      "host",
      "scheduler",
    ]);
  });

  it("a connector's inbound opens the session on demand and its completed response is delivered back through it", async () => {
    const delivered: Outbound[] = [];
    let door: ConnectorContext["inbound"] | undefined;
    const chat = defineConnector({
      name: "chat",
      start: (ctx) => void (door = ctx.inbound),
      deliver: async (message) => void delivered.push(message),
    });
    const { stores } = await setup({
      turns: [[say("hello back"), finish()]],
      host: { connectors: [chat] },
    });
    await door!({ sessionId: "chat:42", input: { messages: "hello" } });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]).toMatchObject({ sessionId: "chat:42", response: "hello back" });
    const [user] = messagesOf(await stores.timeline.read("chat:42"));
    expect(user?.metadata?.["source"]).toBe("chat");
  });

  it("connectors start at host start and stop before any session closes", async () => {
    const order: string[] = [];
    const probe = defineConnector({
      name: "probe",
      start: (ctx) => ctx.owner.defer(() => void order.push("connector stopped")),
    });
    const { host, session } = await setup({
      turns: [[finish()]],
      host: { connectors: [probe] },
    });
    expect(["host", "scheduler", "probe"].map((n) => host.connectors.status(n))).toEqual([
      "running",
      "running",
      "running",
    ]);
    session.scope.owner.defer(() => void order.push("session closed"));
    await host[Symbol.asyncDispose]();
    expect(order).toEqual(["connector stopped", "session closed"]);
    expect(host.connectors.status("probe")).toBe("stopped");
  });

  it("a connector whose start throws is marked failed and host start rejects", async () => {
    const broken = defineConnector({
      name: "broken",
      start: () => {
        throw new Error("no token");
      },
    });
    await expect(setup({ turns: [[finish()]], host: { connectors: [broken] } })).rejects.toThrow(
      "no token",
    );
  });

  it("registering a second connector under a taken name throws", async () => {
    const { host } = await setup({ turns: [[finish()]] });
    await expect(
      host.connectors.register(defineConnector({ name: "host", start: () => {} })),
    ).rejects.toBeInstanceOf(ConnectorExists);
  });

  it("the drive's clock is the scheduler connector: with connectors stopped a sleeping execution is never re-driven", async () => {
    const { host, session, stores, model } = await setup({
      turns: [
        [...call("c1", "nap"), finish("tool_use")],
        [say("awake"), finish()],
      ],
      tools: [echoTool("nap", async (_input, ctx) => (await ctx.sleep(Date.now() + 10), "rested"))],
    });
    const turn = await session.send({ messages: "nap" });
    expect(await turn.result).toMatchObject({ status: "parked" });
    await host.connectors[Symbol.asyncDispose]();
    await tick(40);
    expect(model.requests).toHaveLength(1);
    expect((await stores.executions.get(turn.executionId))?.status).toBe("running");
  });
});
