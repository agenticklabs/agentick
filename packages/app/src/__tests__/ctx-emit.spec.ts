import { describe, expect, expectTypeOf, it } from "vitest";

import { guardToolDispatch, system } from "@agentick/compiler";
import { scriptedAdapter } from "@agentick/model/testing";
import type { ChannelEmit } from "@agentick/session";
import {
  ChannelReservedError,
  SESSION_STATUS_CHANNEL,
  type AgentContext,
  type SessionHarnessProtocol,
  type ToolHandlerCtx,
  type TreeHandlerCtx,
} from "@agentick/spec";
import { createTool, tool } from "@agentick/tool";
import { waitFor } from "@agentick/utils/testing";

import { createApp } from "../create-app.js";

interface Notice {
  readonly message: string;
}

function subscribe<T>(session: SessionHarnessProtocol, channel: string): T[] {
  const received: T[] = [];
  session.channel<T>(channel).subscribe((payload) => received.push(payload));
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

describe("ctx.emit", () => {
  it("a tool handler's emit reaches a session.channel subscriber", async () => {
    const notify = createTool({
      name: "notify",
      description: "Notify",
      handler: async (_input, { ctx }) => {
        await ctx.emit!("notice", { message: "working" }, { kind: "info" });
        return "shown";
      },
    });

    const { app, received } = await run(() => [system("probe"), tool(notify)], "notice");

    await waitFor(() => received.length === 1);
    expect(received).toEqual([{ message: "working" }]);
    await app.close();
  });

  it("rejects on a reserved channel and publishes nothing there", async () => {
    let failure: unknown;
    const notify = createTool({
      name: "notify",
      description: "Notify",
      handler: async (_input, { ctx }) => {
        failure = await ctx.emit!(SESSION_STATUS_CHANNEL, { status: "idle" }).catch((e) => e);
        return "tried";
      },
    });

    const { app, received } = await run(
      () => [system("probe"), tool(notify)],
      SESSION_STATUS_CHANNEL,
    );

    expect(failure).toBeInstanceOf(ChannelReservedError);
    expect(received).not.toContainEqual({ status: "idle" });
    await app.close();
  });

  it("a tree guard's emit reaches a session.channel subscriber", async () => {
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
          await ctx.emit!("notice", { message: "admitted" });
          return "proceed" as const;
        }),
      ],
      "notice",
    );

    await waitFor(() => received.length === 1);
    expect(received).toEqual([{ message: "admitted" }]);
    await app.close();
  });

  it("types emit on the handler ctxs and not on the render ctx", () => {
    expectTypeOf<ToolHandlerCtx["emit"]>().toEqualTypeOf<ChannelEmit | undefined>();
    expectTypeOf<TreeHandlerCtx["emit"]>().toEqualTypeOf<ChannelEmit | undefined>();
    expectTypeOf<AgentContext>().not.toHaveProperty("emit");
  });
});
