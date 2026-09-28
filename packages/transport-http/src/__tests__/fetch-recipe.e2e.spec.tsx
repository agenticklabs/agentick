/**
 * The route-handler recipe, end to end: a `globalThis` gateway singleton built
 * from `@agentick/gateway/react`, the app's own `identity`, and a route whose
 * handlers are `gateway.handle(req)`. The framework client talks to it through
 * a `fetch` that builds a web `Request` and awaits the route's `Response` — the
 * CSRF handshake, the notification stream and the streamed send all included.
 */

import "@agentick/timeline/client";

import { afterEach, describe, expect, it } from "vitest";
import { createClient, type Client } from "@agentick/client-core";
import {
  AuthorizerRequiredError,
  allow,
  createGateway,
  type GatewayHarness,
} from "@agentick/gateway/react";
import { scriptedAdapter } from "@agentick/model/testing";
import { ErrorCode, type Authorizer } from "@agentick/spec";
import { Timeline } from "@agentick/timeline/react";

import { http } from "../client/index.js";
import { fetchServerTransport, type Identity } from "../server/fetch.js";

const URL_BASE = "http://127.0.0.1/api/agentick";

function TravelAgent() {
  return <Timeline />;
}

/** The app's own sign-in, reduced to a header. */
function identity(req: Request): Identity | Response {
  const user = req.headers.get("x-user");
  return user !== null ? { principal: `user:${user}` } : new Response(null, { status: 401 });
}

const singleton = globalThis as { agentickRecipe?: Promise<GatewayHarness> };

function recipeGateway(authorizer: Authorizer | undefined): Promise<GatewayHarness> {
  return (singleton.agentickRecipe ??= (async () => {
    const gateway = await createGateway({
      transports: [fetchServerTransport({ identity }).transport],
      model: scriptedAdapter("pong"),
      ...(authorizer !== undefined ? { authorizer } : {}),
    });
    await gateway.createApp(<TravelAgent />, { appId: "travel" });
    await gateway.listen();
    return gateway;
  })());
}

/** `export async function POST(req) { return (await gateway).handle(req); }`, and GET/DELETE alike. */
const route = async (req: Request) => (await singleton.agentickRecipe!).handle(req);

async function browser(user: string): Promise<Client> {
  const client = await createClient({
    transport: http({
      url: URL_BASE,
      headers: { "x-user": user },
      fetch: (input, init) => {
        const req = new Request(input, init);
        req.headers.set("host", "127.0.0.1");
        return route(req);
      },
    }),
  });
  await client.connect();
  return client;
}

const say = (text: string) => ({ messages: [{ role: "user" as const, content: text }] });

const codeOf = (err: unknown): number | undefined => {
  const e = err as { code?: number; error?: { code?: number }; cause?: { code?: number } };
  return e.error?.code ?? e.code ?? e.cause?.code;
};

afterEach(async () => {
  const gateway = await singleton.agentickRecipe?.catch(() => undefined);
  delete singleton.agentickRecipe;
  await gateway?.close();
});

describe("route-handler recipe", () => {
  it('under allow({ sessions: "own" }) the owner sends and reads its history; another principal cannot', async () => {
    await recipeGateway(allow({ sessions: "own" }));
    const alice = await browser("alice");
    const bob = await browser("bob");

    const result = await alice.session("trip-1").send(say("plan a trip")).result;
    expect(result.response).toBe("pong");
    const page = await alice.session("trip-1").timeline.history();
    expect(page.entries.length).toBeGreaterThan(0);

    const refused = await Promise.all([
      bob
        .session("trip-1")
        .send(say("what did alice plan?"))
        .result.then(() => undefined, codeOf),
      bob
        .session("trip-1")
        .timeline.history()
        .then(() => undefined, codeOf),
    ]);
    expect(refused).toEqual([ErrorCode.Forbidden, ErrorCode.Forbidden]);

    await alice.close();
    await bob.close();
  });

  it("signing callers in without an authorizer fails at listen(), naming the helpers", async () => {
    await expect(recipeGateway(undefined)).rejects.toBeInstanceOf(AuthorizerRequiredError);
    await expect(singleton.agentickRecipe).rejects.toThrow(
      /allow\(\{ sessions: "own" \}\).*staticGrants.*claims\(\)/,
    );
  });
});
