/**
 * The EMBEDDED gateway entry door (C4.5) — driven through the ACTUAL
 * `fetchServerTransport` handler by constructing web-standard `Request`
 * objects and asserting the `Response`. No Node `http.Server`, no port: this
 * is the fetch-native surface an adopter mounts inside Hono / Nitro / Next.js.
 *
 * The door is a `ServerTransport`: the handler closes over a host slot that
 * `transport.listen(host)` fills and `transport.close()` sweeps. Covers the
 * ten acceptance proofs — identity round-trip, identity short-circuit,
 * fail-closed default + host-managed opt-out, scope enforcement through the
 * existing authorizeDispatch path, the subscription stream, a compile-only
 * mount example, gateway-close sweeps sessions, and the pre-listen refusal.
 * ServerTransport conformance (the 6 probes) runs in `server-transport.spec.ts`.
 */

import { describe, expect, it } from "vitest";
import { claims, createGateway, allow, staticGrants, type GatewayHarness } from "@agentick/gateway";
import type { Authorizer } from "@agentick/spec";
import { spyAuthorizer } from "@agentick/transport/testing";
import { waitFor } from "@agentick/utils/testing";

import {
  fetchServerTransport,
  type FetchHandler,
  type FetchHandlerOptions,
  type Identity,
} from "../server/fetch-handler.js";

const URL_BASE = "http://127.0.0.1/agentick";

/**
 * Construct the transport, bind it to a fresh gateway (the ADR 84 §2
 * `listen(host)` step), and hand back the handler + a teardown.
 */
async function bound(
  authorizer: Authorizer,
  options: FetchHandlerOptions,
): Promise<{ gateway: GatewayHarness; handler: FetchHandler; teardown: () => Promise<void> }> {
  const gateway = await createGateway({ authorizer });
  const { transport, handler } = fetchServerTransport(options);
  await transport.listen(gateway);
  return {
    gateway,
    handler,
    teardown: async () => {
      await transport.close();
      await gateway.close();
    },
  };
}

/** Build a POST Request carrying a JSON-RPC frame. Host is loopback so the
 *  default web-security host allow-list admits it. */
function rpc(method: string, params: unknown = {}, sessionId?: string): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Host: "127.0.0.1",
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  return new Request(URL_BASE, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function body(res: Response): Promise<any> {
  return JSON.parse(await res.text());
}

describe("embedded fetch handler — identity round-trip (proof 1)", () => {
  it("a stubbed identity fn supplies a principal; dispatch sees THAT principal", async () => {
    const spy = spyAuthorizer();
    const { handler, teardown } = await bound(spy.authorizer, {
      csrf: false,
      identity: () => ({ principal: "alice", scopes: ["gateway:list_apps"] }),
    });

    const res = await handler(rpc("gateway/list_apps"));
    const payload = await body(res);

    expect(res.status).toBe(200);
    expect(payload.result).toBeDefined();
    expect(payload.error).toBeUndefined();
    // The authorizer at the dispatch choke point saw the identity fn's principal.
    expect(spy.seen).toContain("alice");

    await teardown();
  });
});

describe("embedded fetch handler — identity short-circuit (proof 2)", () => {
  it("identity fn returning a Response is delivered verbatim; nothing reaches dispatch", async () => {
    const spy = spyAuthorizer();
    const rejection = new Response(JSON.stringify({ why: "host said no" }), {
      status: 401,
      headers: { "X-Host-Auth": "denied" },
    });
    const { handler, teardown } = await bound(spy.authorizer, {
      csrf: false,
      identity: () => rejection,
    });

    const res = await handler(rpc("gateway/list_apps"));

    expect(res.status).toBe(401);
    expect(res.headers.get("X-Host-Auth")).toBe("denied");
    expect((await body(res)).why).toBe("host said no");
    // The choke point was never reached — the host's own rejection stopped it.
    expect(spy.seen).toHaveLength(0);

    await teardown();
  });
});

describe("embedded fetch handler — fail-closed default + host-managed opt-out (proof 3)", () => {
  it("no identity fn → refused with a typed error (fail closed)", async () => {
    const spy = spyAuthorizer();
    const { handler, teardown } = await bound(spy.authorizer, { csrf: false });

    const res = await handler(rpc("gateway/list_apps"));
    const payload = await body(res);

    expect(res.status).toBe(401);
    expect(payload.error._tag).toBe("IngressAuthRequired");
    expect(spy.seen).toHaveLength(0);

    await teardown();
  });

  it('security: "host-managed" with no identity fn → proceeds as the local pole', async () => {
    const spy = spyAuthorizer();
    const { handler, teardown } = await bound(spy.authorizer, { security: "host-managed" });

    const res = await handler(rpc("gateway/list_apps"));
    const payload = await body(res);

    expect(res.status).toBe(200);
    expect(payload.result).toBeDefined();
    // Local pole: dispatch ran with no principal.
    expect(spy.seen).toContain(undefined);

    await teardown();
  });
});

describe("embedded fetch handler — scopes flow through authorizeDispatch (proof 4)", () => {
  it("in-scope method is allowed; out-of-scope method is DENIED by the existing choke point", async () => {
    // One gateway, two transports bound to it (each with a different scope set).
    const gateway = await createGateway({ authorizer: claims() });

    const inScope = fetchServerTransport({
      csrf: false,
      identity: () => ({ principal: "alice", scopes: ["gateway:list_apps"] }),
    });
    const outOfScope = fetchServerTransport({
      csrf: false,
      identity: () => ({ principal: "alice", scopes: ["session:send"] }),
    });
    await inScope.transport.listen(gateway);
    await outOfScope.transport.listen(gateway);

    const allowed = await body(await inScope.handler(rpc("gateway/list_apps")));
    expect(allowed.result).toBeDefined();
    expect(allowed.error).toBeUndefined();

    const denied = await body(await outOfScope.handler(rpc("gateway/list_apps")));
    expect(denied.result).toBeUndefined();
    // WireRpcError.forbidden → JSON-RPC Forbidden (-32003).
    expect(denied.error.code).toBe(-32003);

    await inScope.transport.close();
    await outOfScope.transport.close();
    await gateway.close();
  });
});

describe("embedded fetch handler — subscription over the handler surface (proof 5)", () => {
  it("GET SSE + sub/subscribe delivers at least one frame, then tears down on cancel", async () => {
    const { gateway, handler, teardown } = await bound(allow({ sessions: "own" }), {
      csrf: false,
      identity: () => ({ principal: "alice", scopes: ["*"] }),
    });

    // Open the persistent SSE notification stream.
    const getRes = await handler(
      new Request(URL_BASE, {
        method: "GET",
        headers: { Accept: "text/event-stream", Host: "127.0.0.1" },
      }),
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Content-Type")).toContain("text/event-stream");
    const sessionId = getRes.headers.get("Mcp-Session-Id")!;
    expect(sessionId).toBeTruthy();

    // Drain the stream in the background, flagging when a subscription event frame lands.
    const reader = getRes.body!.getReader();
    const decoder = new TextDecoder();
    let acc = "";
    let sawEvent = false;
    const pump = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          acc += decoder.decode(value, { stream: true });
          if (acc.includes("notifications/subscription/event")) sawEvent = true;
        }
      } catch {
        /* cancelled */
      }
    })();

    // Subscribe on the SAME session id (gateway scope), then emit gateway events.
    const subRes = await body(
      await handler(
        rpc(
          "sub/subscribe",
          { subscriptionId: "http-sub-1", scope: { kind: "gateway" } },
          sessionId,
        ),
      ),
    );
    // Echoed, not minted.
    expect(subRes.result.subscriptionId).toBe("http-sub-1");

    // Re-emit each poll until the frame is observed (absorbs the subscribe→bus race).
    await waitFor(
      () => {
        gateway.emitCapabilitiesChanged();
        return sawEvent;
      },
      { timeoutMs: 3_000, pollMs: 25, description: "subscription event frame" },
    );
    expect(sawEvent).toBe(true);

    // Teardown: cancelling the reader detaches the stream (heartbeat cleared).
    await reader.cancel();
    await pump;

    await teardown();
  });
});

describe("embedded fetch handler — web-security stays ON by default when embedded", () => {
  it("a cross-site request is rejected (security applies MORE, not less, when embedded)", async () => {
    const { handler, teardown } = await bound(spyAuthorizer().authorizer, {
      identity: () => ({ principal: "alice" }),
    });

    const res = await handler(
      new Request(URL_BASE, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "127.0.0.1",
          Origin: "https://evil.example",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "gateway/list_apps", params: {} }),
      }),
    );

    expect(res.status).toBe(403);
    await teardown();
  });
});

describe("embedded fetch handler — gateway.close() sweeps live sessions (proof 9)", () => {
  it("gateway-owned transport: close() closes open SSE streams and unbinds", async () => {
    // The REAL ownership path — the gateway binds the transport at listen()
    // and sweeps it at close().
    const { transport, handler } = fetchServerTransport({
      csrf: false,
      identity: () => ({ principal: "alice", scopes: ["*"] }),
    });
    const gateway = await createGateway({
      authorizer: allow({ sessions: "own" }),
      transports: [transport],
    });
    await gateway.listen();

    const getRes = await handler(
      new Request(URL_BASE, {
        method: "GET",
        headers: { Accept: "text/event-stream", Host: "127.0.0.1" },
      }),
    );
    const reader = getRes.body!.getReader();
    // The `: connected` frame proves the stream is live before close.
    const first = await reader.read();
    expect(first.done).toBe(false);

    // gateway.close() fans out to transport.close() → sweeps the session →
    // closeWire() closes the SSE controller. The reader observes end-of-stream.
    await gateway.close();
    let done = false;
    for (let i = 0; i < 50 && !done; i++) {
      const r = await reader.read();
      done = r.done;
    }
    expect(done).toBe(true);

    // The transport is unbound now — a subsequent request is refused honestly.
    const after = await handler(rpc("gateway/list_apps"));
    expect(after.status).toBe(503);
  });
});

describe("embedded fetch handler — pre-listen / post-close refusal (proof 10)", () => {
  it("a request before listen() → honest 503 with a typed JSON-RPC error", async () => {
    // Constructed but never bound (the handler is mounted at app-setup, before
    // the gateway exists).
    const { transport, handler } = fetchServerTransport({
      csrf: false,
      identity: () => ({ principal: "alice" }),
    });

    const res = await handler(rpc("gateway/list_apps"));
    const payload = await body(res);

    expect(res.status).toBe(503);
    expect(payload.error.code).toBe(-32600); // InvalidRequest — the gateway-closed mapping
    expect(payload.error.data.reason).toBe("not-listening");

    // Bind, and the same request now dispatches.
    const gateway = await createGateway({ authorizer: allow({ sessions: "own" }) });
    await transport.listen(gateway);
    const ok = await handler(rpc("gateway/list_apps"));
    expect(ok.status).toBe(200);

    // Close, and it refuses again (post-close is the same not-listening state).
    await transport.close();
    const afterClose = await handler(rpc("gateway/list_apps"));
    expect(afterClose.status).toBe(503);

    await gateway.close();
  });
});

describe("embedded fetch handler — Hono-style mount typechecks (proof 6)", () => {
  it("mounts as app.all('/agentick/*', (c) => handler(c.req.raw))", async () => {
    // A minimal shape of the fetch-native frameworks (Hono / Nitro / Next).
    interface HonoLikeContext {
      readonly req: { readonly raw: Request };
    }
    interface HonoLikeApp {
      all(path: string, fn: (c: HonoLikeContext) => Response | Promise<Response>): void;
    }

    // The drawn adopter code — construct + mount BEFORE the gateway exists.
    const { transport, handler } = fetchServerTransport({
      identity: async (req): Promise<Identity | Response> => {
        const token = req.headers.get("authorization");
        if (!token) return new Response(null, { status: 401 });
        return { principal: "user-123", user: { tenantId: "acme" }, scopes: ["session:send"] };
      },
    });

    const calls: string[] = [];
    const app: HonoLikeApp = {
      all(path, fn) {
        calls.push(path);
        void fn;
      },
    };
    app.all("/agentick/*", (c) => handler(c.req.raw));

    expect(calls).toEqual(["/agentick/*"]);
    expect(typeof handler).toBe("function");

    // …then the gateway owns it.
    const gateway = await createGateway({
      authorizer: staticGrants({ grants: {} }),
      transports: [transport],
    });
    await gateway.listen();
    await gateway.close();
  });
});

describe("embedded fetch handler — a connection belongs to the principal that opened it (B-25)", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  async function twoUsers() {
    return bound(allow({ sessions: "own" }), {
      csrf: false,
      identity: (req) => ({ principal: req.headers.get("x-user") ?? "anonymous" }),
    });
  }

  function as(user: string, req: Request): Request {
    const headers = new Headers(req.headers);
    headers.set("x-user", user);
    return new Request(req, { headers });
  }

  function stream(sessionId?: string): Request {
    return new Request(URL_BASE, {
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        Host: "127.0.0.1",
        ...(sessionId !== undefined ? { "Mcp-Session-Id": sessionId } : {}),
      },
    });
  }

  it("connection ids are random UUIDs", async () => {
    const { handler, teardown } = await twoUsers();
    const first = await handler(as("alice", rpc("gateway/list_apps")));
    const second = await handler(as("alice", rpc("gateway/list_apps")));
    const ids = [first, second].map((r) => r.headers.get("Mcp-Session-Id"));
    expect(ids[0]).toMatch(UUID);
    expect(ids[1]).toMatch(UUID);
    expect(ids[0]).not.toBe(ids[1]);
    await teardown();
  });

  it("POST with another principal's Mcp-Session-Id is refused 404; the opener keeps it", async () => {
    const { handler, teardown } = await twoUsers();
    const opened = await handler(as("alice", rpc("gateway/list_apps")));
    const sessionId = opened.headers.get("Mcp-Session-Id")!;

    expect((await handler(as("bob", rpc("gateway/list_apps", {}, sessionId)))).status).toBe(404);
    expect((await handler(as("alice", rpc("gateway/list_apps", {}, sessionId)))).status).toBe(200);
    await teardown();
  });

  it("GET with another principal's Mcp-Session-Id is refused 404", async () => {
    const { handler, teardown } = await twoUsers();
    const opened = await handler(as("alice", stream()));
    const sessionId = opened.headers.get("Mcp-Session-Id")!;

    expect((await handler(as("bob", stream(sessionId)))).status).toBe(404);
    await opened.body!.cancel();
    await teardown();
  });

  it("DELETE with another principal's Mcp-Session-Id is refused 404 and leaves the stream open", async () => {
    const { handler, teardown } = await twoUsers();
    const opened = await handler(as("alice", stream()));
    const sessionId = opened.headers.get("Mcp-Session-Id")!;
    const reader = opened.body!.getReader();
    await reader.read();

    const refused = await handler(
      as(
        "bob",
        new Request(URL_BASE, {
          method: "DELETE",
          headers: { Host: "127.0.0.1", "Mcp-Session-Id": sessionId },
        }),
      ),
    );
    expect(refused.status).toBe(404);
    const stillOpen = await Promise.race([
      reader.read().then(() => "frame"),
      new Promise((resolve) => setTimeout(() => resolve("open"), 50)),
    ]);
    expect(stillOpen).toBe("open");
    await reader.cancel();
    await teardown();
  });
});

describe("embedded fetch handler — what the gateway reads off the transport", () => {
  it("reports authenticates exactly when an identity callback is configured", () => {
    expect(
      fetchServerTransport({ identity: () => ({ principal: "a" }) }).transport.authenticates,
    ).toBe(true);
    expect(fetchServerTransport({ security: "host-managed" }).transport.authenticates).toBe(false);
  });

  it("exposes the handler as transport.handle, the door gateway.handle(req) routes through", () => {
    const { transport, handler } = fetchServerTransport({ security: "host-managed" });
    expect(transport.handle).toBe(handler);
  });
});
