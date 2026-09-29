import { describe, expect, expectTypeOf, it } from "vitest";

import { guardToolDispatch, system } from "@agentick/compiler";
import { scriptedAdapter } from "@agentick/model/testing";
import {
  ChannelReservedError,
  SESSION_STATUS_CHANNEL,
  type AgentContext,
  type ChannelEventMeta,
  type ChannelsClientHandle,
  type ChannelsHandle,
  type SessionHarnessProtocol,
  type ToolHandlerCtx,
  type TreeHandlerCtx,
} from "@agentick/spec";
import { createTool, tool } from "@agentick/tool";
import { waitFor } from "@agentick/utils/testing";

import { createApp } from "../create-app.js";

declare global {
  namespace Agentick {
    interface Channels {
      "ctx-channels-spec:progress": { pct: number };
    }
  }
}

interface Notice {
  readonly message: string;
}

interface Received<T> {
  readonly payload: T;
  readonly meta: ChannelEventMeta;
}

interface Caller {
  opId?: string;
  executionId?: string;
}

function subscribe<T>(session: SessionHarnessProtocol, channel: string): Received<T>[] {
  const received: Received<T>[] = [];
  session.channels.subscribe(channel, (payload, meta) =>
    received.push({ payload: payload as T, meta }),
  );
  return received;
}

async function run(root: (ctx: AgentContext) => unknown[], channel: string) {
  const app = await createApp(root as never, {
    model: scriptedAdapter([{ toolCalls: [{ name: "notify" }] }, "done"]),
  });
  const session = await app.createSession();
  const received = subscribe<Notice>(session, channel);
  await new Promise((r) => setTimeout(r, 30));
  await (
    await session.send({ messages: [{ role: "user", content: "go" }] })
  ).result;
  return { app, session, received };
}

describe("ctx.channels", () => {
  it("a tool handler's publish reaches a host subscriber as the dispatch", async () => {
    const caller: Caller = {};
    const notify = createTool({
      name: "notify",
      description: "Notify",
      handler: async (_input, { ctx }) => {
        caller.opId = ctx.opId;
        caller.executionId = ctx.executionId;
        await ctx.channels!.publish("notice", { message: "working" }, { kind: "info" });
        return "shown";
      },
    });

    const { app, received } = await run(() => [system("probe"), tool(notify)], "notice");

    await waitFor(() => received.length === 1);
    expect(received[0]!.payload).toEqual({ message: "working" });
    expect(caller.opId).toBeDefined();
    expect(caller.executionId).toBeDefined();
    expect(received[0]!.meta).toMatchObject({
      parentOpId: caller.opId,
      executionId: caller.executionId,
      metadata: { kind: "info" },
    });
    await app.close();
  });

  it("rejects on a reserved channel and publishes nothing there", async () => {
    let failure: unknown;
    const notify = createTool({
      name: "notify",
      description: "Notify",
      handler: async (_input, { ctx }) => {
        failure = await ctx
          .channels!.publish(SESSION_STATUS_CHANNEL, { status: "idle" })
          .catch((e: unknown) => e);
        return "tried";
      },
    });

    const { app, received } = await run(
      () => [system("probe"), tool(notify)],
      SESSION_STATUS_CHANNEL,
    );

    expect(failure).toBeInstanceOf(ChannelReservedError);
    expect(received.map((r) => r.payload)).not.toContainEqual({ status: "idle" });
    await app.close();
  });

  it("a tree guard's publish reaches a host subscriber as the guarded operation", async () => {
    const caller: Caller = {};
    const notify = createTool({
      name: "notify",
      description: "Notify",
      handler: async () => "shown",
    });

    const { app, received } = await run(
      () => [
        system("probe"),
        tool(notify),
        guardToolDispatch(async (_call, ctx) => {
          caller.opId = ctx.opId;
          await ctx.channels!.publish("notice", { message: "admitted" });
          return "proceed" as const;
        }),
      ],
      "notice",
    );

    await waitFor(() => received.length === 1);
    expect(received[0]!.payload).toEqual({ message: "admitted" });
    expect(caller.opId).toBeDefined();
    expect(received[0]!.meta.parentOpId).toBe(caller.opId);
    await app.close();
  });

  it("a handler's request resolves with the host's onRequest response", async () => {
    let answer: unknown;
    const notify = createTool({
      name: "notify",
      description: "Ask",
      handler: async (_input, { ctx }) => {
        answer = await ctx.channels!.request("approval", { action: "deploy" }, { timeoutMs: 2000 });
        return "asked";
      },
    });
    const app = await createApp((() => [system("probe"), tool(notify)]) as never, {
      model: scriptedAdapter([{ toolCalls: [{ name: "notify" }] }, "done"]),
    });
    const session = await app.createSession();
    const seen: unknown[] = [];
    session.channels.onRequest("approval", (payload, request) => {
      seen.push(payload);
      void request.respond({ approved: true });
    });
    const published = subscribe(session, "approval");
    await new Promise((r) => setTimeout(r, 30));

    await (
      await session.send({ messages: [{ role: "user", content: "go" }] })
    ).result;

    expect(seen).toEqual([{ action: "deploy" }]);
    expect(answer).toEqual({ approved: true });
    expect(published).toEqual([]);
    await app.close();
  });

  it("stops delivering after unsubscribe, and session.channel(name) is a view of the collection", async () => {
    const app = await createApp((() => [system("probe")]) as never, {
      model: scriptedAdapter(["done"]),
    });
    const session = await app.createSession();
    const viaCollection: unknown[] = [];
    const viaHandle: unknown[] = [];
    const off = session.channels.subscribe("board", (payload) => viaCollection.push(payload));
    session.channel("board").subscribe((payload) => viaHandle.push(payload));
    await new Promise((r) => setTimeout(r, 30));

    await session.channel("board").publish({ n: 1 });
    await waitFor(() => viaCollection.length === 1 && viaHandle.length === 1);
    off();
    await session.channels.publish("board", { n: 2 });
    await waitFor(() => viaHandle.length === 2);

    expect(viaCollection).toEqual([{ n: 1 }]);
    expect(viaHandle).toEqual([{ n: 1 }, { n: 2 }]);
    await app.close();
  });

  it("types channels on the handler ctxs and not on the render ctx", () => {
    expectTypeOf<ToolHandlerCtx["channels"]>().toEqualTypeOf<ChannelsHandle | undefined>();
    expectTypeOf<TreeHandlerCtx["channels"]>().toEqualTypeOf<ChannelsHandle | undefined>();
    expectTypeOf<AgentContext>().not.toHaveProperty("channels");
  });

  it("types a declared channel's payload on every surface and leaves the rest unknown", () => {
    const surfaces = [
      {} as ChannelsHandle,
      {} as SessionHarnessProtocol["channels"],
      {} as ChannelsClientHandle,
    ] as const;
    for (const channels of surfaces) {
      expectTypeOf(channels.publish<"ctx-channels-spec:progress">)
        .parameter(1)
        .toEqualTypeOf<{ pct: number }>();
      expectTypeOf(channels.publish<"undeclared">)
        .parameter(1)
        .toBeUnknown();
      // @ts-expect-error a declared channel rejects the wrong payload
      void (() => channels.publish("ctx-channels-spec:progress", { pct: "40" }));
      void (() =>
        channels.subscribe("ctx-channels-spec:progress", (payload) => {
          expectTypeOf(payload).toEqualTypeOf<{ pct: number }>();
        }));
      void (() =>
        channels.subscribe("undeclared", (payload) => {
          expectTypeOf(payload).toBeUnknown();
        }));
    }
  });
});
