import { describe, expect, it } from "vitest";
import { SessionClosedError } from "@agentick/spec";
import { text } from "@agentick/spec/blocks";
import { finish, say } from "../model/scripted.ts";
import { messageEntry } from "../stores/index.ts";
import { collectStream, setup } from "./fixtures.ts";

describe("session harness — send happy path", () => {
  it("returns a handle whose .result resolves to a result", async () => {
    const { session } = await setup({ turns: [[say("hi"), finish()]] });
    const handle = await session.send({ messages: "hi" });
    expect(handle.executionId).toMatch(/^exec:/);
    const result = await handle.result;
    expect(typeof result.response).toBe("string");
    expect(Array.isArray(result.output)).toBe(true);
    expect(result.executionId).toBe(handle.executionId);
    expect(result.ticks).toBeGreaterThanOrEqual(1);
    await session.end();
  });

  it("populates response from assistant text blocks", async () => {
    const { session } = await setup({ turns: [[say("the answer "), say("is 42"), finish()]] });
    const result = await (await session.send({ messages: "?" })).result;
    expect(result.response).toContain("42");
    await session.end();
  });
});

describe("session harness — state applicator", () => {
  it("appendEntry reports one appended id per entry", async () => {
    const { session } = await setup({ turns: [[finish()]] });
    const res = await session.appendEntry(
      messageEntry({ id: "u1", role: "user", content: [text("marker")] }),
    );
    expect(res.appendedEntryIds).toEqual(["u1"]);
    await session.end();
  });
});

describe("session harness — end", () => {
  it("end is idempotent", async () => {
    const { session } = await setup({ turns: [[finish()]] });
    await session.end();
    await expect(session.end()).resolves.toBeUndefined();
  });

  it("send after end rejects", async () => {
    const { session } = await setup({ turns: [[finish()]] });
    await session.end();
    await expect(session.send({ messages: "x" })).rejects.toBeInstanceOf(SessionClosedError);
  });
});

describe("session harness — execution handle shape", () => {
  it("handle exposes events() and .result", async () => {
    const { session } = await setup({ turns: [[say("x"), finish()]] });
    const handle = await session.send({ messages: "x" });
    expect(typeof handle.events[Symbol.asyncIterator]).toBe("function");
    expect(typeof handle.result.then).toBe("function");
    const [events, result] = await Promise.all([collectStream(handle.events), handle.result]);
    expect(result.executionId).toBe(handle.executionId);
    expect(events.map((e) => e.type)).toEqual([
      "execution-start",
      "tick-start",
      "content-delta",
      "tick-end",
      "execution-end",
      "result",
    ]);
    expect(events.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5, 6]);
    await session.end();
  });
});
