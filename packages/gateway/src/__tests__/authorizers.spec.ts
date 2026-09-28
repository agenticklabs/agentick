import { describe, expect, it } from "vitest";
import type { AuthorizeInput } from "@agentick/spec";

import { allow, claims, staticGrants } from "../authorizers.js";

const onSession = (
  owner: AuthorizeInput["targetOwner"],
  principal?: string,
): Pick<AuthorizeInput, "target" | "targetOwner"> => ({
  target: { sessionId: "s1", ...(principal !== undefined ? { principal } : {}) },
  targetOwner: owner,
});

describe("bundled authorizers", () => {
  it("staticGrants: exact, surface-glob, and star patterns; deny without grant", async () => {
    const a = staticGrants({ grants: { alice: ["timeline:compact", "knobs:*"], root: ["*"] } });
    expect((await a.authorize({ principal: "alice", scope: "timeline:compact" })).allowed).toBe(
      true,
    );
    expect((await a.authorize({ principal: "alice", scope: "knobs:set" })).allowed).toBe(true);
    expect((await a.authorize({ principal: "alice", scope: "skills:remove" })).allowed).toBe(false);
    expect((await a.authorize({ principal: "root", scope: "anything:at-all" })).allowed).toBe(true);
    expect((await a.authorize({ scope: "timeline:compact" })).allowed).toBe(false);
  });

  it('allow({ sessions: "own" }), staticGrants and claims refuse another principal\'s session', async () => {
    const input = { principal: "alice", scope: "session:send", tokenScopes: ["*"] };
    for (const a of [
      allow({ sessions: "own" }),
      staticGrants({ grants: { alice: ["*"] } }),
      claims(),
    ]) {
      const res = await a.authorize({ ...input, ...onSession("owned", "bob") });
      expect(res).toEqual({ allowed: false, reason: "target-principal-mismatch" });
    }
  });

  it('allow({ sessions: "any" }) admits another principal\'s session and a lost owner', async () => {
    const a = allow({ sessions: "any" });
    const send = { principal: "alice", scope: "session:send" };
    expect((await a.authorize({ ...send, ...onSession("owned", "bob") })).allowed).toBe(true);
    expect((await a.authorize({ ...send, ...onSession("lost") })).allowed).toBe(true);
  });

  it('allow({ sessions: "own" }) admits its own session, a new one, and calls that name no session', async () => {
    const a = allow({ sessions: "own" });
    const send = { principal: "alice", scope: "session:dispatch" };
    expect((await a.authorize({ ...send, ...onSession("owned", "alice") })).allowed).toBe(true);
    expect((await a.authorize({ ...send, ...onSession("new") })).allowed).toBe(true);
    expect((await a.authorize({ principal: "alice", scope: "app:list_sessions" })).allowed).toBe(
      true,
    );
  });

  it('allow({ sessions: "own" }) refuses an unowned session to a principal and admits it to the local pole', async () => {
    const a = allow({ sessions: "own" });
    expect(
      await a.authorize({ principal: "alice", scope: "session:send", ...onSession("unowned") }),
    ).toEqual({ allowed: false, reason: "target-unowned" });
    expect((await a.authorize({ scope: "session:send", ...onSession("unowned") })).allowed).toBe(
      true,
    );
  });

  it('a lost owner is refused to every principal by allow({ sessions: "own" }), staticGrants and claims', async () => {
    const input = { principal: "alice", scope: "session:send", tokenScopes: ["*"] };
    for (const a of [
      allow({ sessions: "own" }),
      staticGrants({ grants: { alice: ["*"] } }),
      claims(),
    ]) {
      expect(await a.authorize({ ...input, ...onSession("lost") })).toEqual({
        allowed: false,
        reason: "target-owner-lost",
      });
    }
  });

  it("methods narrows either sessions mode to the matching scopes", async () => {
    for (const sessions of ["own", "any"] as const) {
      const a = allow({ sessions, methods: ["session:send", "timeline:*"] });
      const mine = { principal: "alice", ...onSession("owned", "alice") };
      expect((await a.authorize({ ...mine, scope: "session:send" })).allowed).toBe(true);
      expect((await a.authorize({ ...mine, scope: "timeline:history" })).allowed).toBe(true);
      expect(await a.authorize({ ...mine, scope: "session:destroy" })).toEqual({
        allowed: false,
        reason: "method-not-allowed",
      });
    }
  });

  it("allow() without sessions fails typechecking and throws naming both values", () => {
    // @ts-expect-error sessions is required
    expect(() => allow()).toThrow(/sessions: "own" or sessions: "any"/);
    // @ts-expect-error sessions is required
    expect(() => allow({})).toThrow(/sessions: "own" or sessions: "any"/);
    // @ts-expect-error sessions is "own" or "any"
    expect(() => allow({ sessions: "all" })).toThrow(/sessions: "own" or sessions: "any"/);
  });
});
