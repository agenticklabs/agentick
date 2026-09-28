import { describe, expect, it } from "vitest";
import type { AuthorizeInput } from "@agentick/spec";

import { allowAll, claims, ownerOnly, staticGrants } from "../authorizers.js";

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

  it("ownerOnly, staticGrants and claims refuse another principal's session", async () => {
    const input = { principal: "alice", scope: "session:send", tokenScopes: ["*"] };
    for (const a of [ownerOnly(), staticGrants({ grants: { alice: ["*"] } }), claims()]) {
      const res = await a.authorize({ ...input, ...onSession("owned", "bob") });
      expect(res).toEqual({ allowed: false, reason: "target-principal-mismatch" });
    }
  });

  it("allowAll admits another principal's session and a lost owner", async () => {
    const a = allowAll();
    const send = { principal: "alice", scope: "session:send" };
    expect((await a.authorize({ ...send, ...onSession("owned", "bob") })).allowed).toBe(true);
    expect((await a.authorize({ ...send, ...onSession("lost") })).allowed).toBe(true);
  });

  it("ownerOnly admits its own session, a new one, and calls that name no session", async () => {
    const a = ownerOnly();
    const send = { principal: "alice", scope: "session:dispatch" };
    expect((await a.authorize({ ...send, ...onSession("owned", "alice") })).allowed).toBe(true);
    expect((await a.authorize({ ...send, ...onSession("new") })).allowed).toBe(true);
    expect((await a.authorize({ principal: "alice", scope: "app:list_sessions" })).allowed).toBe(
      true,
    );
  });

  it("ownerOnly refuses an unowned session to a principal and admits it to the local pole", async () => {
    const a = ownerOnly();
    expect(
      await a.authorize({ principal: "alice", scope: "session:send", ...onSession("unowned") }),
    ).toEqual({ allowed: false, reason: "target-unowned" });
    expect((await a.authorize({ scope: "session:send", ...onSession("unowned") })).allowed).toBe(
      true,
    );
  });

  it("a lost owner is refused to every principal by ownerOnly, staticGrants and claims", async () => {
    const input = { principal: "alice", scope: "session:send", tokenScopes: ["*"] };
    for (const a of [ownerOnly(), staticGrants({ grants: { alice: ["*"] } }), claims()]) {
      expect(await a.authorize({ ...input, ...onSession("lost") })).toEqual({
        allowed: false,
        reason: "target-owner-lost",
      });
    }
  });
});
