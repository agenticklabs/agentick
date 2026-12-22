/**
 * A subscription names its session in `scope`, not `sessionId`; the authorizer
 * must see that session as the target, or `allow({ sessions: "own" })` lets a
 * caller read events from another principal's or an unowned session's tree.
 */

import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { defineWireExtension, type JsonRpcRequest, type WireExtension } from "@agentick/spec";
import { allow, createGateway } from "@agentick/gateway";

import { dispatchRequest, targetSessionIdOf, type DispatchSink } from "../server/dispatch.js";

declare global {
  namespace Agentick {
    interface WireMethods {
      "scoped/probe": { params: { scope: { kind: string; id?: string } }; result: { ok: true } };
    }
  }
}

const probe: WireExtension = defineWireExtension({
  name: "@test/scoped-probe",
  namespace: "scoped",
  methods: { "scoped/probe": async () => ({ ok: true as const }) },
});

const appOptions = {
  root: {} as unknown,
  executor: {
    target: { kind: "language-model" as const, provider: "mock", modelId: "stub" },
    project: () => ({}) as never,
    execute: () => Effect.succeed({}) as never,
    executeStream: undefined,
    normalize: () => ({}) as never,
    run: () => Effect.succeed({}) as never,
    abort: () => Effect.succeed(undefined) as never,
  } as never,
  compiler: {
    mount: () => Effect.succeed({}) as never,
    unmount: () => Effect.succeed(undefined) as never,
    render: () => Effect.succeed({}) as never,
    snapshot: () => Effect.succeed({}) as never,
  } as never,
};

const sink: DispatchSink = {
  sendNotification: () => {},
  registerSubscription: () => {},
  unregisterSubscription: () => {},
  registerInFlight: () => {},
  unregisterInFlight: () => {},
};

const req = (kind: string, id?: string): JsonRpcRequest => ({
  jsonrpc: "2.0",
  id: 1,
  method: "scoped/probe",
  params: { scope: { kind, ...(id !== undefined ? { id } : {}) } },
});

describe("the session a scoped request targets", () => {
  it("is its sessionId, else a session or session-tree scope's id", () => {
    expect(targetSessionIdOf({ sessionId: "s1" })).toBe("s1");
    expect(targetSessionIdOf({ sessionId: "s1", scope: { kind: "session", id: "s1" } })).toBe("s1");
    expect(targetSessionIdOf({ scope: { kind: "session-tree", id: "s2" } })).toBe("s2");
    expect(targetSessionIdOf({ scope: { kind: "session", id: "s3" } })).toBe("s3");
    expect(targetSessionIdOf({ scope: { kind: "app", id: "a1" } })).toBeUndefined();
    expect(targetSessionIdOf({})).toBeUndefined();
  });

  it("cannot be two sessions — a decoy sessionId does not vouch for the scope", () => {
    for (const kind of ["session", "session-tree"]) {
      expect(() => targetSessionIdOf({ sessionId: "mine", scope: { kind, id: "theirs" } })).toThrow(
        /not authorized/,
      );
    }
  });

  it("is refused under allow({ sessions: 'own' }) when the tree's root is unowned or another principal's", async () => {
    const gw = await createGateway({
      authorizer: allow({ sessions: "own" }),
      wireExtensions: [probe],
    });
    await gw.listen();
    const app = await gw.createApp({} as unknown, appOptions as never);
    const mine = await app.createSession({ principal: "alice" });
    const theirs = await app.createSession({ principal: "bob" });
    const background = await app.createSession({});
    const as = (kind: string, id: string) =>
      dispatchRequest(gw, req(kind, id), sink, { identity: { principal: "alice", scopes: [] } });

    expect("result" in (await as("session-tree", mine.id))).toBe(true);
    expect("error" in (await as("session-tree", theirs.id))).toBe(true);
    expect("error" in (await as("session-tree", background.id))).toBe(true);
    expect("error" in (await as("session", background.id))).toBe(true);
    await gw.close();
  });

  it("does not let alice subscribe to bob's session by naming her own beside it", async () => {
    const gw = await createGateway({ authorizer: allow({ sessions: "own" }) });
    await gw.listen();
    const app = await gw.createApp({} as unknown, appOptions as never);
    const mine = await app.createSession({ principal: "alice" });
    const theirs = await app.createSession({ principal: "bob" });
    const subscribed: string[] = [];
    const subscribe = (kind: string, id: string) =>
      dispatchRequest(
        gw,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "sub/subscribe",
          params: { sessionId: mine.id, subscriptionId: `${kind}:${id}`, scope: { kind, id } },
        },
        { ...sink, registerSubscription: (id: string) => void subscribed.push(id) },
        { identity: { principal: "alice", scopes: [] } },
      );

    expect("result" in (await subscribe("session", mine.id))).toBe(true);
    expect("error" in (await subscribe("session", theirs.id))).toBe(true);
    expect("error" in (await subscribe("session-tree", theirs.id))).toBe(true);
    expect(subscribed).toHaveLength(1);
    await gw.close();
  });
});
