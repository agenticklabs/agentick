import { describe, expect, it, vi } from "vitest";
import { echoTool, setup } from "../../__conformance__/fixtures.ts";
import { claim } from "../../host/lease.ts";
import { call, finish, say } from "../../model/scripted.ts";
import { veto, proceed } from "../../runtime/outcome.ts";
import { schema } from "../../runtime/__tests__/fixtures.ts";
import { timelineKey } from "../../stores/index.ts";
import { createTool, Tool } from "../../tools/tool.ts";
import type { JournalEntry } from "../../substrate/journal.ts";
import { AgentickError } from "@agentick/spec";
import { Loop } from "../lifecycle.ts";

const number = schema((v): v is number => typeof v === "number");
const count = (handler: (input: { n: number }) => Promise<unknown>) =>
  createTool({
    name: "count",
    description: "count",
    input: schema((v): v is { n: number } => typeof (v as { n?: unknown })?.n === "number"),
    output: number,
    handler: handler as (input: { n: number }) => Promise<number>,
  });

const tagOf = (error: unknown) =>
  error instanceof AgentickError ? error._tag : `foreign ${String(error)}`;

describe("errors — every failure the loop produces is an AgentickError", () => {
  it("drives every failure path in the drive: each failed journal outcome and each rejection is an AgentickError", async () => {
    const rejections: unknown[] = [];
    const failures: unknown[] = [];
    const reject = (promise: Promise<unknown>) =>
      promise.then(
        () => undefined,
        (e: unknown) => void rejections.push(e),
      );
    const record = (entries: readonly JournalEntry[]) =>
      entries.forEach((e) => e.outcome?.kind === "failed" && failures.push(e.outcome.error));

    const provider = await setup({ turns: [[say("x"), { fail: new Error("provider down") }]] });
    await reject((await provider.session.send({ messages: "go" })).result);

    const unstable = await setup({
      turns: [[finish()]],
      postCollection: [async () => [timelineKey("s1")]],
    });
    await reject((await unstable.session.send({ messages: "go" })).result);

    const tools = await setup({
      turns: [
        [
          ...call("c1", "ghost"),
          ...call("c2", "count", { n: "one" }),
          ...call("c3", "wrong", { n: 1 }),
          ...call("c4", "breaks"),
          ...call("c5", "send_sms"),
          ...call("c6", "approve"),
          finish("tool_use"),
        ],
      ],
      tools: [
        count(async () => 1),
        { ...count(async () => "not a number"), name: "wrong" },
        echoTool("breaks", async () => {
          throw new Error("tool broke");
        }),
        echoTool("send_sms"),
        echoTool(
          "approve",
          async (_input, ctx) => (await ctx.elicit.form({ title: "ok?", lingerMs: 0 })).action,
        ),
      ],
      principal: "owner",
    });
    tools.host.guard(Tool.Dispatch, (input) =>
      input.name === "send_sms" ? veto("not here") : proceed,
    );
    const parked = await tools.session.send({ messages: "go" });
    await parked.result;
    const ask = { executionId: parked.executionId, askId: "ask:0:c6", action: "accept" } as const;
    await reject(tools.session.answer(ask, "mallory"));
    await tools.session.answer(ask).then((answered) => answered.turn?.result.catch(() => {}));
    await reject(tools.session.answer(ask));
    await reject(tools.session.drive("exec:missing"));

    const ticks = await setup({ turns: [[say("x"), finish()]] });
    ticks.session.guard(Loop.Tick, () => veto("stop here"));
    await reject((await ticks.session.send({ messages: "go" })).result);

    const ending = await setup({ turns: [[say("x"), { hold: new Promise(() => {}) }]] });
    const live = await ending.session.send({ messages: "go" });
    await vi.waitFor(() => expect(ending.model.signals).toHaveLength(1));
    const ended = reject(live.result);
    await ending.session.end();
    await ended;
    await reject(ending.session.send({ messages: "late" }));

    const leased = await setup({ turns: [[finish()]], host: { id: "A", leaseMs: 10 } });
    await leased.stores.executions.put({
      id: "e1",
      sessionId: "s1",
      status: "running",
      tick: 0,
      steps: {},
    });
    const stale = await claim(leased.session, "e1");
    await reject(claim({ ...leased.session, hostId: "B" }, "e1"));
    await new Promise((resolve) => setTimeout(resolve, 15));
    await claim({ ...leased.session, hostId: "B" }, "e1");
    await reject(stale.setStep("x", { status: "started", at: 0 }));

    for (const { host } of [provider, unstable, tools, ticks, ending, leased])
      record(host.substrate.journal.entries);

    expect(
      [...rejections, ...failures].filter((e) => !(e instanceof AgentickError)).map(tagOf),
    ).toEqual([]);
    const seen = new Set(
      [...rejections, ...failures].flatMap((e) => {
        const cause = (e as { cause?: unknown }).cause;
        return cause instanceof AgentickError ? [tagOf(e), tagOf(cause)] : [tagOf(e)];
      }),
    );
    expect([...seen]).toEqual(
      expect.arrayContaining([
        "StreamFailed",
        "UnstableTree",
        "ToolNotFoundError",
        "ToolValidationError",
        "OutputInvalid",
        "ToolHandlerError",
        "Vetoed",
        "Parked",
        "HandlerError",
        "AskClosed",
        "ExecutionNotFound",
        "OwnerClosed",
        "SessionClosedError",
        "LeaseHeld",
        "LeaseLost",
      ]),
    );
  });
});
