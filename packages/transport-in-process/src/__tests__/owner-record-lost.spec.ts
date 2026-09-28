/**
 * B-19: a restart that keeps a session's history and loses its owner record.
 *
 * Two gateways over one surviving timeline store stand in for one process and
 * its restart. The session records live in memory, so the second gateway has
 * none: the gate reports the target's owner as `lost`, and `allow({ sessions: "own" })`
 * refuses it to everyone rather than letting the first sender claim it. With a
 * session store that also survives, the owner is known and only the owner
 * gets in.
 */

import { describe, expect, it } from "vitest";

import { fakeCompiler } from "@agentick/compiler/testing";
import { createGateway, allow } from "@agentick/gateway";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { InMemorySessionStore } from "@agentick/session";
import { ErrorCode, type ContentBlock, type SessionStore } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { defineTimeline, MemoryTimelineStore } from "@agentick/timeline";
import { dispatchRequest, type DispatchHost, type DispatchSink } from "@agentick/transport";

const survives = <T extends object>(store: T): T => Object.assign(store, { backend: "surviving" });

async function boot(timeline: MemoryTimelineStore, sessions?: SessionStore) {
  const journal = new MemoryJournal();
  const bus = new LocalEventBus();
  const inbox = new LocalInbox();
  const executor = new FakeLanguageModelExecutor("b19-exec", journal, bus, inbox, {
    scripted: {
      result: {
        specVersion: "2026-05-08",
        output: [blocks.text("pong") satisfies ContentBlock],
        stopReason: "end",
      },
    },
  });
  await executor.ready;
  const gateway = await createGateway({ authorizer: allow({ sessions: "own" }) });
  const app = await gateway.createApp({
    appId: "chat",
    root: null,
    options: {
      modelExecutor: executor,
      compiler: fakeCompiler(),
      timeline: defineTimeline({ store: timeline }),
      ...(sessions !== undefined ? { sessions: { store: sessions } } : {}),
    },
  });
  await gateway.listen();
  return { gateway, app };
}

const sink: DispatchSink = {
  sendNotification: () => {},
  registerSubscription: () => {},
  unregisterSubscription: () => {},
  registerInFlight: () => {},
  unregisterInFlight: () => {},
};

let id = 0;
async function call(gateway: DispatchHost, principal: string, method: string, params: unknown) {
  const response = await dispatchRequest(
    gateway,
    { jsonrpc: "2.0", id: ++id, method, params } as never,
    sink,
    { identity: { principal } },
  );
  return "error" in response ? { code: response.error?.code } : { ok: true };
}

const send = (text: string) => ({
  sessionId: "s1",
  messages: [{ role: "user", content: [{ type: "text", text }] }],
});

describe("owner record lost across a restart (B-19)", () => {
  it("the restarted gateway refuses the session to every principal; nobody inherits the history", async () => {
    const timeline = survives(new MemoryTimelineStore());
    const first = await boot(timeline);
    await first.app.createSession({ sessionId: "s1", principal: "alice" });
    expect(await call(first.gateway, "alice", "session/send", send("alice secret"))).toEqual({
      ok: true,
    });
    await first.gateway.close();
    expect(await timeline.keys({})).not.toEqual([]);

    const restarted = await boot(timeline);
    expect(restarted.gateway.ownerRecordsComplete).toBe(false);
    const forbidden = { code: ErrorCode.Forbidden };
    expect(
      await call(restarted.gateway, "bob", "session/send", send("what did alice say?")),
    ).toEqual(forbidden);
    expect(await call(restarted.gateway, "alice", "session/send", send("hello again"))).toEqual(
      forbidden,
    );
    expect(restarted.app.getSession("s1")).toBeUndefined();
    await restarted.gateway.close();
  });

  it("with surviving session records the owner keeps the session and another principal is refused", async () => {
    const timeline = survives(new MemoryTimelineStore());
    const sessions = survives(new InMemorySessionStore());
    const first = await boot(timeline, sessions);
    await first.app.createSession({ sessionId: "s1", principal: "alice" });
    await call(first.gateway, "alice", "session/send", send("alice secret"));
    await first.gateway.close();

    const restarted = await boot(timeline, sessions);
    expect(restarted.gateway.ownerRecordsComplete).toBe(true);
    expect(await call(restarted.gateway, "bob", "session/send", send("hi"))).toEqual({
      code: ErrorCode.Forbidden,
    });
    expect(await call(restarted.gateway, "alice", "session/send", send("hello again"))).toEqual({
      ok: true,
    });
    await restarted.gateway.close();
  });
});
