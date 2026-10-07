import { describe, expect, it, vi } from "vitest";
import { messagesOf, setup } from "../../__conformance__/fixtures.ts";
import { finish, say, started, type ScriptStep } from "../../model/scripted.ts";
import { Model } from "../lifecycle.ts";

describe("the model step is a streaming operation", () => {
  it("a pipeThrough middleware on Model.Generate sees every chunk in order before the drive persists it", async () => {
    const { session, stores } = await setup({ turns: [[say("hel"), say("lo"), finish()]] });
    const seen: string[] = [];
    session.use(Model.Generate, async (input, _ctx, next) =>
      (await next(input)).pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            seen.push(chunk.type === "content-delta" ? chunk.delta : chunk.type);
            controller.enqueue(chunk);
          },
        }),
      ),
    );
    await (
      await session.send({ messages: "hi" })
    ).result;
    expect(seen).toEqual(["message-start", "hel", "lo", "message-end", "message"]);
    expect(messagesOf(await stores.timeline.read("s1"))[1]?.content).toEqual([
      { type: "text", text: "hello" },
    ]);
  });

  it("the model:generate record ends when its stream closes: one start, one end, no chunk records", async () => {
    const { host, session } = await setup({ turns: [[say("a"), say("b"), say("c"), finish()]] });
    const turn = await session.send({ messages: "hi" });
    await turn.result;
    const generate = host.substrate.journal.read({ prefix: "model:generate" });
    expect(generate).toHaveLength(1);
    expect(generate[0]?.outcome).toMatchObject({ kind: "succeeded" });
  });

  it("a cancelled model stream yields an interrupted outcome and the drive's partial entry is unchanged", async () => {
    const { host, session, stores, model } = await setup({
      turns: [[say("thinking"), { hold: new Promise(() => {}) }]],
    });
    const turn = await session.send({ messages: "go" });
    await vi.waitFor(() => expect(model.signals).toHaveLength(1));
    await vi.waitFor(async () =>
      expect(messagesOf(await stores.timeline.read("s1"))[1]?.metadata?.["chunks"]).toHaveLength(2),
    );
    await host.abort(turn.executionId);
    await expect(turn.result).rejects.toBeDefined();
    const [generate] = host.substrate.journal.read({ prefix: "model:generate" });
    expect(generate?.outcome).toMatchObject({ kind: "interrupted" });
    const partial = messagesOf(await stores.timeline.read("s1"))[1];
    expect(partial?.metadata).toMatchObject({
      status: "interrupted",
      chunks: [started, say("thinking")],
    });
    expect(partial?.content).toEqual([{ type: "text", text: "thinking" }]);
  });
});

describe("the execution handle's events", () => {
  it("hold at most the high-water mark of unread events, then error with EventsOverflow instead of growing", async () => {
    const chatty: ScriptStep[] = [...Array.from({ length: 20 }, (_, i) => say(`${i}`)), finish()];
    const { session } = await setup({ turns: [chatty], host: { eventsHighWaterMark: 4 } });
    const turn = await session.send({ messages: "talk" });
    await expect(turn.result).resolves.toMatchObject({ status: "completed" });
    const reader = turn.events.getReader();
    const read: unknown[] = [];
    const failure = await (async () => {
      for (;;) {
        const next = await reader.read();
        if (next.done) return undefined;
        read.push(next.value);
      }
    })().catch((error: unknown) => error);
    expect(read).toHaveLength(4);
    expect(failure).toMatchObject({ name: "EventsOverflow", highWaterMark: 4 });
  });

  it("a consumer that keeps up reads every event and the stream closes with the drive", async () => {
    const chatty: ScriptStep[] = [...Array.from({ length: 20 }, (_, i) => say(`${i}`)), finish()];
    const { session } = await setup({ turns: [chatty], host: { eventsHighWaterMark: 4 } });
    const turn = await session.send({ messages: "talk" });
    const events = [];
    for await (const event of turn.events) events.push(event);
    expect(events.filter((e) => e.type === "content-delta")).toHaveLength(20);
    expect(events.at(-1)?.type).toBe("result");
  });
});
