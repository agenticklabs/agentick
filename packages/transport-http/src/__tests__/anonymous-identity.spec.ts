import { afterEach, describe, expect, it, vi } from "vitest";
import { createGateway, allow } from "@agentick/gateway";

import { anonymousIdentity, fetchServerTransport } from "../server/fetch.js";

const SECRET = "test-secret";

function call(identify: ReturnType<typeof anonymousIdentity>, url: string, cookie?: string) {
  const reply = { headers: new Headers() };
  const req = new Request(url, cookie !== undefined ? { headers: { cookie } } : {});
  return { identity: identify(req, reply), setCookie: reply.headers.get("set-cookie") };
}

const cookieValue = (setCookie: string | null) => setCookie!.split(";")[0]!;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("anonymousIdentity()", () => {
  it("mints a signed HttpOnly SameSite=Lax cookie, and the cookie maps back to the same principal", () => {
    const identify = anonymousIdentity({ secret: SECRET });
    const first = call(identify, "http://127.0.0.1/api");
    expect(first.identity.principal).toMatch(/^anon:[0-9a-f-]{36}$/);
    expect(first.identity.user).toEqual({ anonymous: true });
    expect(first.setCookie).toMatch(
      /^agentick_anon=[^;]+\.[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/,
    );

    const again = call(identify, "http://127.0.0.1/api", cookieValue(first.setCookie));
    expect(again.identity.principal).toBe(first.identity.principal);
    expect(again.setCookie).toBeNull();
  });

  it("sets Secure over https", () => {
    expect(
      call(anonymousIdentity({ secret: SECRET }), "https://app.example/api").setCookie,
    ).toMatch(/; Secure$/);
  });

  it("ignores a tampered cookie and mints a new principal", () => {
    const identify = anonymousIdentity({ secret: SECRET });
    const first = call(identify, "http://127.0.0.1/api");
    const [name, signed] = cookieValue(first.setCookie).split("=");
    const forged = `${name}=00000000-0000-4000-8000-000000000000.${signed!.split(".")[1]}`;
    const forgedCall = call(identify, "http://127.0.0.1/api", forged);
    expect(forgedCall.identity.principal).not.toBe("anon:00000000-0000-4000-8000-000000000000");
    expect(forgedCall.setCookie).not.toBeNull();
  });

  it("refuses to start without a secret, naming the environment variable", () => {
    vi.stubEnv("AGENTICK_ANONYMOUS_SECRET", "");
    expect(() => anonymousIdentity()).toThrow(/AGENTICK_ANONYMOUS_SECRET/);
  });

  it("warns in production unless acknowledged", () => {
    vi.stubEnv("NODE_ENV", "production");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    anonymousIdentity({ secret: SECRET });
    anonymousIdentity({ secret: SECRET, acknowledgeProduction: true });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("through the fetch transport, the minted cookie rides the response and is not re-set once presented", async () => {
    const { transport, handler } = fetchServerTransport({
      csrf: false,
      identity: anonymousIdentity({ secret: SECRET }),
    });
    const gateway = await createGateway({
      transports: [transport],
      authorizer: allow({ sessions: "own" }),
    });
    await gateway.listen();
    const listApps = (cookie?: string) =>
      handler(
        new Request("http://127.0.0.1/api", {
          method: "POST",
          headers: {
            Host: "127.0.0.1",
            "Content-Type": "application/json",
            ...(cookie !== undefined ? { cookie } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "gateway/list_apps", params: {} }),
        }),
      );

    const minted = await listApps();
    expect(minted.status).toBe(200);
    expect(minted.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Lax/);
    const presented = await listApps(cookieValue(minted.headers.get("set-cookie")));
    expect(presented.headers.get("set-cookie")).toBeNull();

    await gateway.close();
  });
});
