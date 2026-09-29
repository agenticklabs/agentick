# Inventory: deployment and the wire (transports, gateway, cluster, pubsub, connector, telemetry-otlp)

Agent: inv-wire. No repo files were edited.

Test run: I ran the tests for all 14 scoped packages from the repo root (`npx vitest run packages/transport* packages/gateway packages/cluster* packages/pubsub packages/connector packages/telemetry-otlp`). Result: 148 files, 1089 passed, 15 skipped, 0 failed. Of the 15 skips, 7 are unix-socket ingress tests that only apply to bearer-token transports (they are gated with `runIf`). I did not identify the other 8.

Probes: I wrote four scripts in the scratchpad (`cluster-probe.mts`, `cluster-probe2.mts`, `http-probe.mts`, `ws-probe.mts`) and ran them with tsx against workspace source. They check behaviour that no test covers. Two of them turned up bugs the test suite misses: dynamic wire commands break in a cluster of two or more nodes, and `gateway.close()` takes about 4 s on HTTP. Both are in section B.

## Summary of what matters most

1. **Clustering does not scale out agent traffic, and it breaks part of the wire.**
   - The cluster inbox registers a handler on the local node only (`packages/cluster/src/wrappers/cluster-inbox.ts:168-181`). But it sends `send` and `ask` calls to the consistent-hash owner of the address (`:190-221`, `:269-272`).
   - Probe: a 2-node local cluster, one app on node 0, a client on node 0. `state/get` failed on 4 of 10 sessions and `timeline/history` on 5 of 10, both with `MethodNotFound` (-32601).
   - `commands/list` returned 6, 13, 5, 10, 12, 5, 5, 1, 5 and 7 commands for identical sessions. On a single node it returns 14 every time. Discovery silently comes back partial.
   - `session/send` over the wire still worked 10 of 10, and so did in-process `session.send` (8 of 8 with 1, 2 and 3 nodes).
   - No test runs an agent session across two or more nodes. `create-gateway-cluster.spec.ts` only checks membership. `example/v2-otto-cluster` uses no gateway, no app and no model.
2. **Nothing in the wire layer makes a lost connection lossless.**
   - The server ignores `fromCursor` and always answers `cursorResume: false` (`packages/transport/src/server/dispatch.ts:404-440`; `TODO(wire-resume)` at `packages/gateway/src/wire/subscriptions-extension.ts:426-445`).
   - The transport-websocket README headline still promises "a drop that doesn't lose events".
3. **`gateway.close({ drain })` ignores `drain`.** The code is `void drain;` at `packages/gateway/src/harness.ts:1750`. The README API table says "Drains by default."
4. **Durability is opt-in, one piece at a time.**
   - The operation journal only has `MemoryJournal`.
   - The session registry only has `InMemorySessionStore` (`packages/app/src/harness.ts:1583`).
   - Timeline history can be durable (`@agentick/timeline-fs`, `@agentick/timeline-postgres`), and so can tasks (`@agentick/tasks-store-postgres`).
   - `DurableJournal` is an interface nothing uses (cluster README gaps).
5. **Serverless or multiple replicas without sticky routing will fail on the HTTP edge** (moderate-high confidence, from code, not run on a platform):
   - The CSRF token is random per process (`packages/transport/src/server/web-security.ts:294`).
   - HTTP session state is an in-memory `Map` (`packages/transport-http/src/server/fetch-handler.ts:139`).
   - Edge runtimes: `@agentick/transport` imports `node:crypto` (`web-security.ts:42`). Whether that works on Vercel Edge is unknown; it is likely a problem.

---

## A) Inventory

Examples use only exported identifiers. I checked each against the source package's barrel. Status key: **SHIPPED** means implemented, tested and exported; **PARTIAL** means it works with the named caveats; **ASPIRATIONAL** means proposed or stubbed but not working.

### Transports

**1. HTTP server transport (the gateway owns the port)**

- **What:** serves the full JSON-RPC protocol at one URL. POST handles requests (the reply is JSON, or SSE when `_meta.progressToken` is set), GET is a notification stream (SSE), DELETE releases the session. By default it binds 127.0.0.1 only.
- **Implementation:** `packages/transport-http/src/server/transport.ts:50`, `server.ts:123`
- **Tests:** `transport-http/src/__tests__/smoke.spec.ts`, `transport-conformance.spec.ts`, `server-transport.spec.ts`, `security.spec.ts`
- **Status: PARTIAL.**
  - Streams have no size bound.
  - No compression.
  - Nothing tests sticky routing or reconnecting the GET stream (README gaps).
  - `gateway.close()` takes about 4 s (ledger B7).
  - The CSRF token is per process (B4).

```ts
import { createGateway } from "@agentick/gateway";
import { httpServerTransport } from "@agentick/transport-http/server";

const gateway = await createGateway({ transports: [httpServerTransport({ port: 3000 })] });
await gateway.listen();
```

**2. Embedded fetch handler (Hono, Next.js, Nitro, Bun, Deno)**

- **What:** a `(req: Request) => Promise<Response>` handler you mount in an existing route table. Your own auth hands back an identity (principal, user, scopes), never a token. Returning a `Response` from `identity` short-circuits the request. Without an `identity` callback it refuses every request with a 401 unless you set `security: "host-managed"`. Requests before `listen()` or after `close()` get a 503.
- **Implementation:** `packages/transport-http/src/server/fetch-handler.ts:134-252`
- **Tests:** `transport-http/src/__tests__/embedded-fetch-handler.spec.ts` (includes a Hono-shaped mount), `server-transport.spec.ts`
- **Status: PARTIAL.** It runs in one long-lived process. Session state is per instance and the CSRF token is per process (B4). The code does not show whether it runs in serverless or edge runtimes.

```ts
import { createGateway } from "@agentick/gateway";
import { fetchServerTransport } from "@agentick/transport-http/fetch";

const { transport, handler } = fetchServerTransport({
  identity: async (req) => ({ principal: req.headers.get("x-user-id") ?? undefined }),
});
const gateway = await createGateway({ transports: [transport] });
await gateway.listen();
export const POST = handler;
export const GET = handler;
export const DELETE = handler;
```

The `x-user-id` header is only illustrative. Real code must verify identity inside `identity`.

**3. HTTP client transport**

- **What:** a `fetch`-based client. Options: `url`, `fetch` override (for rotating tokens), `headers`, and `reconnect` with jittered backoff.
- **Implementation:** `packages/transport-http/src/client/transport.ts:59`
- **Tests:** `transport-http/src/__tests__/transport-conformance.spec.ts`, `client-204.spec.ts`, `smoke.spec.ts`
- **Status: SHIPPED.** After a 403 on CSRF the client does not re-handshake (`transport.ts:145-148` only captures the token from successful responses). Whether it recovers is unverified.

```ts
import { createClient } from "@agentick/client";
import { http } from "@agentick/transport-http/client";

const client = await createClient({ transport: http({ url: "http://127.0.0.1:3000" }) });
await client.connect();
const { apps } = await client.gateway().listApps();
```

**4. WebSocket server and client transport**

- **What:** one socket carries many requests and subscriptions. Auth is checked once at the upgrade. The `agentick-rpc-v1` subprotocol is required. The client reconnects with jittered backoff, sends keepalive pings, and uses `globalThis.WebSocket` by default. `allowQueryToken` is available and off by default.
- **Implementation:** `packages/transport-websocket/src/server/transport.ts:55`, `client/transport.ts:82`
- **Tests:** `transport-websocket/src/__tests__/smoke.spec.ts`, `reconnect.spec.ts`, `reconnect-e2e.spec.ts`, `reconnect-to-new-gateway.spec.ts`, `security.spec.ts`, `ingress-authn.spec.ts`, `shared-server-coexistence.spec.ts`, `custom-ws-ctor.spec.ts`
- **Status: PARTIAL.**
  - Resubscribing after a reconnect works, but it is not gap-free: the server ignores `fromCursor` (B2).
  - Streams and outbound `ws.send` have no size bound (`bufferedAmount` is not checked).
  - `maxPayload` is left at the `ws` default of 100 MB.
  - No per-message compression.
  - The client does not carry its connection id on reconnect, so a load balancer cannot sticky-route. The README itself calls this "broken for clustered ones".
  - The server's heartbeat-termination branch is untested.

```ts
import { createGateway } from "@agentick/gateway";
import { webSocketServerTransport } from "@agentick/transport-websocket/server";
import { websocket } from "@agentick/transport-websocket/client";

const gateway = await createGateway({ transports: [webSocketServerTransport({ port: 8080 })] });
await gateway.listen();
const transport = websocket({ url: "ws://127.0.0.1:8080" });
```

**5. Unix socket transport (a CLI or TUI talking to a daemon on the same host)**

- **What:** newline-delimited JSON-RPC over `node:net`. The package refuses to resolve under the `browser` export condition.
- **Implementation:** `packages/transport-unix-socket/src/server/transport.ts:28`, `client/transport.ts:51`
- **Tests:** `transport-unix-socket/src/__tests__/smoke.spec.ts`, `reconnect-e2e.spec.ts`, `socket-failures.spec.ts`, `ndjson-frame-limit.spec.ts`, `listen-errors.spec.ts`, `ingress-authn.spec.ts`
- **Status: PARTIAL.**
  - The README admits a reconnect bug: if the daemon is still down when the first redial happens, the client stays in `connecting` forever (`TODO(uds-redial)`, `src/client/transport.ts`).
  - No identity from the connecting process (`SO_PEERCRED`).
  - No helper to remove a stale socket file.
  - Batch decoding and in-flight cancel are wired but not tested in this package.

```ts
import { createGateway } from "@agentick/gateway";
import { unixSocketServerTransport } from "@agentick/transport-unix-socket/server";

const gateway = await createGateway({
  transports: [unixSocketServerTransport({ path: "/tmp/agent.sock" })],
});
await gateway.listen();
```

**6. In-process transport**

- **What:** calls the gateway directly with no serialization, for tests and single-process apps. `wireParity: true` round-trips payloads through JSON so wire-shape bugs show up in tests. `inProcessServerTransport()` is a no-op server transport so an in-process deployment can list it alongside network transports.
- **Implementation:** `packages/transport-in-process/src/transport.ts:159`, `server-transport.ts:22`
- **Tests:** 35 spec files in `transport-in-process/src/__tests__/`, including `session-send-e2e`, `timeline-history-e2e`, `subscription-principal-isolation`, `progress-fan-in-e2e`, `session-resume-e2e` and `wire-parity-capabilities`
- **Status: SHIPPED.**

```ts
import { createGateway } from "@agentick/gateway";
import { createClient } from "@agentick/client";
import { inProcessTransport } from "@agentick/transport-in-process";

const gateway = await createGateway();
await gateway.listen();
const client = await createClient({ transport: inProcessTransport({ gateway }) });
await client.connect();
```

**7. Several transports on one Node server**

- **What:** HTTP and WebSocket attach to a server you already own via `{ httpServer }`. Neither closes it, and requests outside the transport's `path` are ignored.
- **Implementation:** `packages/transport-http/src/server/transport.ts`, `packages/transport-websocket/src/server/transport.ts`
- **Test:** `transport-websocket/src/__tests__/shared-server-coexistence.spec.ts`
- **Status: SHIPPED.**

```ts
import { createServer } from "node:http";
import { createGateway } from "@agentick/gateway";
import { httpServerTransport } from "@agentick/transport-http/server";
import { webSocketServerTransport } from "@agentick/transport-websocket/server";

const server = createServer();
const gateway = await createGateway({
  transports: [
    httpServerTransport({ httpServer: server, path: "/rpc" }),
    webSocketServerTransport({ httpServer: server }),
  ],
});
await gateway.listen();
server.listen(8080);
```

**8. Web-security defaults**

- **What:**
  - Binds loopback only by default.
  - Rejects cross-site requests (`Sec-Fetch-Site: cross-site` or a foreign `Origin`).
  - Allows only loopback names and configured `allowedHosts` in the `Host` header.
  - Trusts forwarded headers only with `trustProxy` and a loopback peer.
  - Requires a CSRF token on POST and DELETE.
  - Never sends a CORS `*`.
- **Implementation:** `packages/transport/src/server/web-security.ts:264`
- **Tests:** `transport/src/__tests__/web-security.spec.ts`, `transport-http/src/__tests__/security.spec.ts`, `transport-websocket/src/__tests__/security.spec.ts`
- **Status: SHIPPED.** Refusals are silent (B8).

**9. Ingress authentication**

- **What:** an `AuthSource` maps a credential to an identity (principal, scopes, user). It runs once per connection on WebSocket and Unix sockets, and once per request on HTTP. Once configured it fails closed. Refusals publish a `gateway:admission:failed` event that contains no credentials.
- **Implementation:** `packages/transport/src/server/ingress.ts:103`, `auth-source.ts` (`staticTokenAuthSource`; values may be a principal string or a full identity)
- **Tests:** the shared suite `transport/src/testing/index.ts` (`runIngressAuthnConformance`), run by every transport's `ingress-authn.spec.ts`, plus `authn-timeout.spec.ts` (HTTP and WS) and `delete-authn.spec.ts`
- **Status: SHIPPED.** The only bundled auth source is a static token table; JWT and OAuth are left to the adopter. `platform` credentials are rejected (`TODO(#146-slice2)`, `auth-source.ts:62`).

```ts
import { staticTokenAuthSource } from "@agentick/transport";
import { webSocketServerTransport } from "@agentick/transport-websocket/server";

webSocketServerTransport({
  port: 8080,
  authSource: staticTokenAuthSource({
    tokens: { "tok-alice": { principal: "alice", scopes: ["session:*"] } },
  }),
});
```

### Gateway

**10. `createGateway`, `listen`, `close`, and hosting several apps**

- **What:** one deployment root that hosts several apps and owns their transports. `listen()` must be called before `createApp`, otherwise it throws `GatewayNotStartedError`. Close order is connectors, then transports, then apps, then extensions, then substrate. Duplicate `appId`s are rejected.
- **Implementation:** `packages/gateway/src/create-gateway.ts`, `harness.ts:1374` (`createApp`), `:1573` (`listen`), `:1604` (`close`)
- **Tests:** `gateway/src/__tests__/harness.spec.ts`, `server-transports.spec.ts`
- **Status: PARTIAL.** The `drain` flag does nothing (`harness.ts:1750`). `createApp` requires `compiler: reactCompiler()` explicitly (`app/src/harness.ts:479`; B10).

```tsx
import { createGateway } from "@agentick/gateway";
import { reactCompiler } from "@agentick/compiler-react";

const gateway = await createGateway();
await gateway.listen();
const app = await gateway.createApp(<Agent />, {
  appId: "support",
  options: { compiler: reactCompiler(), model },
});
```

**11. Authorization: one checkpoint, bundled policies**

- **What:** every request's scope defaults to its method name (`crm/deleteContact` requires `crm:deleteContact`). A declared role adds to that requirement; it never replaces it. The bundled policies are `staticAuthorizer`, `claimsAuthorizer`, `permissiveAuthorizer`, and the default `unconfiguredAuthorizer`.
  - The default denies any authenticated principal and admits only the anonymous local caller.
  - All policies enforce the same-principal rule: you can only target your own sessions.
  - A session can carry a scope ceiling (`requiredScopes`) that no policy and no hook can waive.
- **Implementation:** `packages/gateway/src/authorizers.ts:48-108`
- **Tests:** `gateway/src/__tests__/dynamic-commands.spec.ts`; in transport: `wire-declarative-auth.spec.ts`, `authorize-seam.spec.ts`, `session-principal.spec.ts`
- **Status: SHIPPED.**

```ts
import { createGateway, staticAuthorizer } from "@agentick/gateway";
const gateway = await createGateway({
  authorizer: staticAuthorizer({ grants: { alice: ["session:*", "timeline:history"] } }),
});
```

**12. Custom wire namespaces (`defineWireExtension`)**

- **What:** adds your own typed JSON-RPC namespace, typed through the global `Agentick.WireMethods`. Each method can carry its own guard, middleware, span attributes and auth. Each method also gets typed gateway hooks (`onBeforeWire<Ns><Method>`).
- **Implementation:** `packages/spec/src/wire/extension.ts:626`, `packages/gateway/src/wire-registry.ts`
- **Tests:** `gateway/src/__tests__/wire-registry.spec.ts`, `wire-framework-extensions.spec.ts`; `transport/src/__tests__/wire-extension-dispatch.spec.ts`, `wire-command-e2e.spec.ts`
- **Status: SHIPPED.** The registry locks at construction, so namespaces cannot be added later, and `gateway:capabilities:changed` cannot fire in normal operation.

```ts
import { defineWireExtension } from "agentick/wire";
import { createGateway } from "agentick";
declare global {
  namespace Agentick {
    interface WireMethods {
      "crm/ping": { params: object; result: { ok: true } };
    }
  }
}
const crm = defineWireExtension({
  name: "@me/crm",
  namespace: "crm",
  methods: { "crm/ping": async () => ({ ok: true as const }) },
});
const gateway = await createGateway({ wireExtensions: [crm] });
```

**13. Dynamic command lane and `commands/list`**

- **What:** any harness command declared `exposure: "wire"` becomes a wire method automatically (`timeline/history`, `state/get`, …), behind the same authorization check. Undeclared commands answer `MethodNotFound`, so probing reveals nothing. `commands/list` only shows what the caller is granted.
- **Implementation:** `packages/gateway/src/dynamic-commands.ts:130`, `:255`
- **Tests:** `gateway/src/__tests__/dynamic-commands.spec.ts`, `timeline-history-grant.spec.ts`; `transport-in-process/src/__tests__/wire-reads-e2e.spec.ts`
- **Status: PARTIAL.**
  - Breaks in a cluster of two or more nodes (my probe, B1).
  - `commands/list` walks a fixed list of surfaces, so `mcp` and adopter namespaces are missing from it (README gaps).
  - Each call costs two inbox asks.

**14. Identity-scoped door: `gateway.as(identity)`**

- **What:** in-process calls go through the same checks as wire calls: `onBeforeWire*` hooks, the authorizer, and stamping the session owner. The session that comes back keeps its full local capabilities.
- **Implementation:** `packages/gateway/src/harness.ts:1161`; interface in `spec/src/protocol/gateway-harness.ts:211`
- **Test:** `gateway/src/__tests__/identity-scoped-dispatch.spec.ts`
- **Status: SHIPPED.**

```ts
const scoped = gateway.as({ principal: "alice", scopes: ["session:*"] });
const session = await scoped.app("support")?.createSession({});
```

**15. Multi-tenant subscription isolation (`sessionNode`, `attachableNodes`)**

- **What:** each caller's subscriptions attach only to that caller's own nodes in the bus tree. The default puts each principal on its own node, and an unauthenticated caller sees the root. There is no per-event filter.
- **Implementation:** `packages/gateway/src/harness.ts:249-257`, `:1143-1157`
- **Tests:** `gateway/src/__tests__/scope-node-seams.spec.ts`, `subscription-teardown.spec.ts`; `transport-in-process/src/__tests__/subscription-principal-isolation.spec.ts`
- **Status: PARTIAL.** Per the README gaps:
  - There is no way to ask for a lateral node (such as a shared room) over the wire.
  - Sharing a session across principals is not built.
  - `session-tree` subscriptions are not partitioned by principal.
  - An app on its own bus is not placed in the tree (`TODO(scope-nodes-app-bus)`).

```ts
const gateway = await createGateway({
  sessionNode: (auth) => [`tenant:${String(auth.user?.tenantId)}`, `user:${auth.principal}`],
});
```

**16. Cross-app session listing and deletion by session id**

- **What:** `gateway/list_sessions` merges every app's sessions into one paged list, scoped to the caller's principal. It uses an adopter-provided `sessionIndex` if there is one, and otherwise merges each app's store (N reads per page). `gateway/destroy_session` works from the session id alone.
- **Implementation:** `packages/gateway/src/wire/session-list.ts`, `harness.ts:1366`
- **Tests:** `transport/src/__tests__/list-sessions-wire.spec.ts`, `destroy-session-wire.spec.ts`
- **Status: SHIPPED.**

**17. Sending to an evicted or unknown session id remounts it**

- **What:** `session/send` to a session that was paged out, or never existed, remounts it and runs the turn. Subscribing does not remount. Two concurrent sends share one remount.
- **Implementation:** `packages/gateway/src/wire/session-extension.ts:108`
- **Test:** `transport-in-process/src/__tests__/session-resume-e2e.spec.ts`
- **Status: SHIPPED.** The turn only resumes with its history if a durable timeline store is configured (item 26).

**18. Progress streaming, including sub-agents (`fanIn`)**

- **What:** a `_meta.progressToken` streams execution events plus `ctx.progress` signals. `fanIn: true` adds signals from descendant sessions.
- **Implementation:** `packages/gateway/src/wire/session-extension.ts:163-245`
- **Test:** `transport-in-process/src/__tests__/progress-fan-in-e2e.spec.ts`
- **Status: PARTIAL.** Only live sessions are covered (not durable), and two apps that reuse the same session id cannot be told apart (README gaps).

**19. Hooks and guards at the gateway, applied to existing sessions too**

- **What:** hooks registered on the gateway reach sessions that already exist, and unsubscribing removes them everywhere. Covers `onBeforeGatewayCreateApp` (can veto or reshape a mount), `onBeforeGatewayAccept`, `onBeforeWire*`, `onBeforeSessionSend`, and `guard` (proceed, veto or defer).
- **Tests:** `gateway/src/__tests__/gateway-app-live-link.spec.ts`, `harness.spec.ts`; `transport/src/__tests__/wire-identity-hook.spec.ts`, `wire-command-e2e.spec.ts`
- **Status: SHIPPED.**

**20. Truncating tool output sent to clients**

- **What:** `truncateToolResults: true | { maxBytes, truncate }` shortens only the copy that goes to clients. The model and the store keep the full result.
- **Test:** `transport/src/__tests__/client-projection.spec.ts`
- **Status: SHIPPED.** Off by default.

**21. Gateway tools inherited by every app and session**

- **What:** `createGateway({ tools })`; app- and session-level tools with the same name win.
- **Test:** `gateway/src/__tests__/layered-tools.spec.ts`
- **Status: SHIPPED.**

**22. Credentials registry shared across the gateway**

- **What:** `credentials` providers; a hosted app shares the gateway's registry.
- **Test:** `gateway/src/__tests__/credentials-slot.spec.tsx`
- **Status: SHIPPED.** Coverage here is about the registry being in place; the credential behaviour itself belongs to the credentials package.

**23. Telemetry (`@agentick/telemetry-otlp`) and trusting a client's `traceparent`**

- **What:**
  - `otlpSink()` sets up OTLP export over http/protobuf, http/json or gRPC, reading `OTEL_*` environment variables (explicit options win, field by field).
  - With telemetry on and no exporter wired, the app auto-discovers this package only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set.
  - The gateway's telemetry setting cascades to every app.
  - `remoteParent: "link" | "parent" | "ignore"` controls how a client's trace header is used.
- **Implementation:** `packages/telemetry-otlp/src/otlp-sink.ts:168`
- **Tests:** `telemetry-otlp/src/__tests__/otlp-sink.spec.ts` (builds exporters only, sends nothing); `gateway/src/__tests__/telemetry-inheritance.spec.ts`, `telemetry-multi-app.spec.ts`, `telemetry-wire-ctx.spec.ts` and `remote-parent-wire.spec.ts` (real OTel processors)
- **Status: SHIPPED.** The gRPC path forwards no headers (documented). No test exports to a live collector.

```ts
import { createGateway } from "@agentick/gateway";
import { createTelemetry } from "@agentick/app";
import { otlpSink } from "@agentick/telemetry-otlp";
const gateway = await createGateway({
  telemetry: createTelemetry({ serviceName: "fleet" }, otlpSink()),
});
```

**24. Connectors (Telegram, SMS, webhooks, queues)**

- **What:** `defineConnector({ name, start, deliver?, stream?, confirm?, app?, session?, send?, ephemeral? })`. Inbound events become turns in a session and replies go out through `deliver`. Connectors start at `listen()` and stop first at `close()`. They can act as a user via `identity`. `gateway.connectors.get(name)?.deliver(...)` sends outbound messages proactively. `connectorProbe()` is exported from `@agentick/connector/testing`.
- **Implementation:** `packages/connector/src/define-connector.ts:14`, `harness.ts`; the slot type is `spec/src/protocol/connectors-harness.ts:61`
- **Tests:** `gateway/src/__tests__/connector.spec.tsx`, `connector-streaming.spec.tsx`, `connector-identity.spec.tsx`; `connector/src/__tests__/plan-inbound.spec.ts`, `confirmations.spec.ts`
- **Status: SHIPPED.** The README says each chat gets a durable session that survives "restarts, after deploys". That is only true with a durable timeline store configured (B11). Stamping the actor per message waits on #302.

```ts
import { createGateway } from "@agentick/gateway";
import { defineConnector } from "@agentick/connector";
const gateway = await createGateway({
  connectors: [
    defineConnector({
      name: "webhook",
      start: ({ inbound }) => {
        onEvent((e) => inbound({ messages: e.text, sessionId: `wh:${e.id}` }));
      },
    }),
  ],
});
```

`onEvent` stands for your own event source.

**25. Serving tools over MCP (`@agentick/mcp/server`)**

- **Mode A, `spawnStandaloneMcpServer`:** exposes tools, prompts and resources over stdio or HTTP. **SHIPPED.** Tests: `packages/mcp/src/server/__tests__/spawn.spec.ts`, `end-to-end.spec.ts`, `transports/__tests__/http-transport.spec.ts`.
- **Mode B, `createGateway({ mcpServers })`:** **ASPIRATIONAL.** There is only a type slot (`mcp/src/server/augment.ts`). `GatewayHarnessOptions` has no `mcpServers` field, and nothing in `gateway/src` handles one.
- **Direct `mcp://gateway/<name>`:** **ASPIRATIONAL.** `McpServerHarness.asClient()` throws "not yet implemented" (`mcp/src/server/harness.ts:542-548`).
- **Exposing gateway sessions as MCP:** no evidence of this. The MCP server projects declared tools, prompts and resources, not agents or sessions.

### Durability and clustering

**26. What survives a process restart**

| State                                      | Default                | Durable option                                                                 | Evidence                                                                                                                    |
| ------------------------------------------ | ---------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Timeline (the conversation)                | `MemoryTimelineStore`  | `@agentick/timeline-fs`, `@agentick/timeline-postgres`                         | `session/src/__tests__/kill-resume.spec.tsx` (runs memory, fs and postgres; postgres skips unless `TIMELINE_PG_URL` is set) |
| Tasks                                      | in-memory              | `@agentick/tasks-store-postgres`                                               | package README                                                                                                              |
| Session registry (owner, status, metadata) | `InMemorySessionStore` | **none shipped**; implement `SessionStore` yourself (`options.sessions.store`) | `app/src/harness.ts:572,1583`; the only implementation is `session/src/session-store.ts:59`                                 |
| Operation journal                          | `MemoryJournal`        | **none**                                                                       | `runtime/src/substrate/memory-journal.ts:85` is the only `OperationJournal` implementation                                  |
| Wire subscriptions and cursors             | live fan-out only      | none; `cursorResume: false`                                                    | `transport/src/server/dispatch.ts:440`                                                                                      |
| Cluster `DurableJournal`                   | not used               | —                                                                              | cluster README gaps: "a seam with no consumer"                                                                              |
| HTTP session map, CSRF token               | per process            | —                                                                              | `fetch-handler.ts:139`, `web-security.ts:294`                                                                               |

- **Status: PARTIAL.** Across a restart the conversation can survive and resume on the next send (item 17). Session ownership, subscriptions and the operation log do not survive.
- **Risk I did not test (moderate confidence):** with a durable timeline and the default in-memory session registry, the owner record is gone after a restart. Remount-on-send (item 17) then has no stored owner to check. Someone should test whether a different principal can then open another principal's conversation history.

**27. Cluster substrate (`@agentick/cluster` plus `-broker`, `-net`, `-ws`, `-redis`)**

- **What:** wraps the gateway's bus and inbox so events fan out and asks route across nodes. Adapters exist for:
  - Unix and TCP with a broker, with auto-election and re-election on one host (`-net`);
  - WebSocket (`-ws`);
  - Redis without a broker (`-redis`).

  The in-memory `defineLocalCluster` is exported from `@agentick/cluster/testing`.

- **Implementation:** `packages/gateway/src/create-gateway.ts`, `cluster/src/define.ts:201`, `wrappers/cluster-inbox.ts`, `wrappers/cluster-event-bus.ts`
- **Tests:** `cluster/src/__tests__/cluster-wrappers.spec.ts`, `composition-across-replicas.spec.ts`, `conformance-against-local.spec.ts`; `cluster-net/src/__tests__/unix-re-election.spec.ts`, `broker-restart.spec.ts`, `conformance-against-{tcp,unix}.spec.ts`; `cluster-ws/src/__tests__/verification.spec.ts`; `cluster-redis/src/__tests__/integration.spec.ts` (against an in-memory fake only); `gateway/src/__tests__/create-gateway-cluster.spec.ts` (membership only)
- **Status: PARTIAL, and it should not be sold as horizontal scaling:**
  - Apps and sessions live only on the node that created them. `app`, `session` and `gateway` code never uses `ownerOf` or partitioning.
  - Bus events stay on the originating node by default (`fanoutMode: "node-local-default"`).
  - The dynamic wire lane breaks (B1).
  - Nothing tests an agent session across nodes.
  - There is no Redis test against a real Redis.
  - The Redis quick start doesn't typecheck with ioredis without a cast (its own README says so).

```ts
import { createGateway } from "@agentick/gateway";
import { defineUnixCluster } from "@agentick/cluster-net";
const gateway = await createGateway({
  cluster: defineUnixCluster({ socketPath: "/tmp/agentick.sock" }),
});
```

**28. `@agentick/pubsub`**

- **What:** in-process notifier helpers for building React stores (`createNotifier`, `createKeyedNotifier`, `createChangeNotifier`, `createLocalPubSub`), usable with `useSyncExternalStore`.
- **Implementation:** `packages/pubsub/src/notifier.ts:39`, `keyed-notifier.ts:66`, `change-notifier.ts:90`, `local-pubsub.ts:131`
- **Tests:** `pubsub/src/__tests__/*.spec.ts` (5 files)
- **Status: SHIPPED.** It is not deployment infrastructure and not distributed pub/sub; the docs site should not present it as such.

---

## B) DX ledger

**B1. High. Dynamic wire commands and `commands/list` break in any cluster of two or more nodes.**

- **Where:** `packages/cluster/src/wrappers/cluster-inbox.ts:168-221`. `register` is local, but `send` and `ask` go to the consistent-hash owner.
- **Evidence:** my 2-node probe. `state/get` failed 4/10, `timeline/history` 5/10, and `commands/list` returned 1–13 commands against 14 on a single node.
- **Fix:** either route a harness to its partition owner when it registers, or send to local-first and fall back to the owner. Add a 2-node gateway-plus-app-plus-client test to `@agentick/gateway`. Until then, the docs must not describe clustering as scale-out.

**B2. High. The WebSocket README headline is false.**

- **Where:**
  - The claim: `packages/transport-websocket/README.md:3-5` ("a drop that doesn't lose events", "the server's bus retains events").
  - Contradicted by its own gaps section and by `gateway/src/wire/subscriptions-extension.ts:426` ("gateway.events is a live fan-out today").
  - `client-core/src/client.ts:101` also advertises `cursorResume: true`, which is honest only about the client half.
- **Fix:** rewrite the headline to say resubscribe is live-only. Build retention, replay and eviction before making the claim again.

**B3. High. `close({ drain })` does nothing.**

- **Where:** `packages/gateway/src/harness.ts:1740-1750` (`void drain;`); the claim is in the gateway README API table ("Drains by default").
- **Impact:** a Kubernetes SIGTERM shutdown gets no graceful drain. Whether in-flight turns are aborted or awaited when an app closes is unknown.
- **Fix:** implement drain (stop accepting, then await in-flight dispatches with a timeout), or remove the parameter and the claim.

**B4. High for serverless and multi-replica. The HTTP edge assumes one long-lived process.**

- **Where:** CSRF token `web-security.ts:294`; session map `fetch-handler.ts:139`; the long-lived GET SSE stream.
- **Impact:**
  - With two or more replicas and no sticky routing, POSTs get a 403 whenever they land on a different instance than the GET bootstrap.
  - The client only picks up the token from successful responses (`transport-http/src/client/transport.ts:145-148`), so it cannot recover from the 403.
  - `session/send` holds the POST open for the whole turn (`session-extension.ts:246`), so platform function time limits apply.
  - Edge runtimes: `@agentick/transport` imports `node:crypto` (`web-security.ts:42`), and the `/fetch` door imports that barrel.
- **Fix:**
  - Derive the CSRF token with an HMAC from a configured secret, or allow a stateless double-submit cookie.
  - Re-handshake on a 403.
  - Document "long-lived Node only; sticky sessions required" today.
  - Switch to `crypto.getRandomValues`.

**B5. High. No example serves an agent over a network.**

- **Where:** `example/` has no use of any HTTP, WebSocket or Unix server transport. `v2-coding-agent` is in-process only; `v2-otto-cluster` has no gateway, app or model.
- **Where:** `example/README.md` describes a v1 Express/SSE app (`createAgentickRouter`), but `example/express` and `example/react` only contain `node_modules`/`dist`.
- **Fix:** add `example/v2-http` (gateway plus `fetchServerTransport` in Hono or Next, plus a `@agentick/client-react` UI) and delete the stale README.

**B6. Medium. No metapackage exists, so the install count is high.**

- **Where:** `packages/agentick/` holds only build leftovers (a tsbuildinfo and `.turbo`, no `package.json`). CLAUDE.md ("metapackage bundles the built-ins") and `packages/mcp/src/index.ts` ("Private workspace package. Bundled into the `agentick` metapackage") describe something that isn't there. `mcp/package.json` also has no `private` flag.
- **Minimum to serve over HTTP:**
  - Server: `@agentick/gateway`, `@agentick/transport-http`, `@agentick/compiler-react` + `react`, a model adapter (for example `@agentick/model-ai-sdk` + `@ai-sdk/openai`). Add `@agentick/transport` for `staticTokenAuthSource`, and `@agentick/timeline-postgres` + `pg` for durability.
  - Client: `@agentick/client`, `@agentick/transport-http`, and likely `@agentick/client-react`.
  - That is roughly 7–9 `@agentick/*` packages.
- **Fix:** ship `agentick` with `agentick/server` and `agentick/client` subpaths, or a `serve(app, { http })` helper.

**B7. Medium. HTTP `gateway.close()` takes about 4 s.**

- **Evidence:** probe: `listen` at 9 ms, `client.close` at 40 ms, `gateway.close` at 4041 ms. WebSocket closes in about 1 ms.
- **Where:** `packages/transport-http/src/server/transport.ts:87-94` calls `server.close()` without `closeIdleConnections()`, so it waits for keep-alive sockets. This is also why every HTTP test takes about 4 s.
- **Fix:** call `server.closeIdleConnections()` (and `closeAllConnections()` on a forced close).

**B8. Medium. Host, Origin and CSRF refusals are silent.**

- **Where:** `transport-http/src/server/server.ts:163-167`, `fetch-handler.ts:165-175`, `transport-websocket/src/server/server.ts:152-156` (there is a `TODO(ADR-92)` at `:193`).
- **Impact:** an empty 403 with no event and no log. The first deploy under a real hostname fails this way until `allowedHosts` is set.
- **Fix:** add a response body with the reason, and publish an admission-failure event for these refusals.

**B9. Medium. The gateway and app READMEs call `client.gateway` as a property.**

- **Where:** `gateway/README.md:68,89,102,108` and `app/README.md:311,420,421`. It is a method: `client.gateway()` (`client-core/src/client.ts:919`; `spec/src/client/handles.ts:92`).
- **Fix:** correct the calls, and add doc-snippet typechecking.

**B10. Medium. Hosting under a gateway loses the React default.**

- **What:** `@agentick/app/react`'s `createApp` fills in `reactCompiler()` (`app/src/react.ts`), but `gateway.createApp` requires `compiler` (`app/src/harness.ts:479`).
- **Fix:** have the gateway take a `compiler` default at construction, or offer a `@agentick/gateway/react` subpath.

**B11. Medium. Durability claims are made without their prerequisites.**

- **Where:** connector README ("durable session… after restarts, after deploys"); the WebSocket reconnect text.
- **Impact:** by default everything is in memory, and no durable `SessionStore` or journal ships.
- **Fix:** add a "Production persistence" page listing the table in item 26, and ship a Postgres `SessionStore`.

**B12. Medium. Cluster documentation oversells.**

- **Where:**
  - `example/v2-otto-cluster/README.md` calls it "the deployment shape an adopter would use", but it runs no agent.
  - Cluster docs don't say that apps and sessions stay on one node.
- **Fix:** say plainly that a cluster today is a shared event and ask channel between independent gateways, and that routing sessions to their owner is not built.

**B13. Medium. The MCP server README describes things that don't work.**

- **Where:** "Mode B `createGateway({ mcpServers })`" and `mcp://gateway/<name>` in `mcp/src/server/README.md:993-1011`.
- **Also:** CLAUDE.md's `createTool` example uses `input:`, but the real field is `inputSchema` (`tool/src/create-tool.ts:71`). This belongs to the authoring inventory.
- **Fix:** mark both features "not built" in the headings.

**B14. Low-medium. `staticTokenAuthSource` and `staticAuthorizer` come from different packages.**

- **What:** the first is in `@agentick/transport`, the second in `@agentick/gateway`.
- **Trap:** adding an `AuthSource` without an `authorizer` locks everyone out, because the default denies every authenticated principal (`authorizers.ts:85`). It is documented but easy to hit.
- **Fix:** re-export both from `@agentick/gateway`. Warn at `listen()` when a transport has an `authSource` and the authorizer is unconfigured.

**B15. Low-medium. Transport READMEs contradict the client README.**

- **What:** every transport quick start uses `@agentick/client-core`, while `client/README.md:3` says "This is the client to install."
- **Fix:** use `@agentick/client` in the transport READMEs.

**B16. Low. Unix socket client can hang.**

- **What:** if a redial fails, the client stays in `connecting` forever. It is documented (`TODO(uds-redial)`) but a trap for daemon supervisors.
- **Fix:** as the README describes (mirror the WebSocket dial path), plus a UDS reconnect end-to-end test.

**B17. Low. No stream size bounds on HTTP or WebSocket, and `ws` `maxPayload` is 100 MB.**

- **Fix:** expose the existing `MultiplexedStream` backpressure policies, and set `maxPayload` to a few MB by default.

**B18. Low. `@agentick/gateway` always pulls in `@agentick/cluster` and `effect`.**

- **Where:** `gateway/package.json`. The gateway only type-imports cluster (`create-gateway.ts:22`).
- **Fix:** make `@agentick/cluster` a type-only or optional peer dependency.

**B19. Low. The missing-model error mentions a component that doesn't exist.**

- **What:** it suggests "a per-tick `<Model>` in the agent tree", but CLAUDE.md says `<Model>` is deferred. The error comes from the model executor (not in my scope).
- **Fix:** remove that suggestion from the message.

**B20. Low. `gateway.close()` swallows transport close errors with no diagnostic.**

- **Where:** `harness.ts:1766-1775`.
- **Fix:** log or publish an event.

## Unknowns

- Whether the packages are on the public npm registry: my `npm view` check hung and I stopped it. Memory notes say the publish target is CodeArtifact.
- Behaviour on actual Vercel Node, Vercel Edge, Lambda or Cloudflare Workers.
- Whether an app close aborts or awaits in-flight turns.
- The cross-principal remount risk after a restart (item 26).
- Whether other inbox consumers besides the dynamic lane (tasks, elicitation, tool sub-dispatch) break in a cluster; only the dynamic lane was probed.

## Checked claim: the default authorizer denies `loadOlder` and `knobs.set` for an authenticated caller

**Confirmed, and the scope is wider than reported.** The rule does not single out those two verbs.

- With no `authorizer` option, the gateway installs `unconfiguredAuthorizer()` (`packages/gateway/src/harness.ts:732`).
- `unconfiguredAuthorizer` refuses every authorize call that carries a principal, with reason `"authorizer-unconfigured"` (`packages/gateway/src/authorizers.ts:85-98`, the check is at `:89-90`).
- `loadOlder()` is sugar over the `timeline/history` wire read (`packages/timeline/src/client/timeline-handle.ts:18`). `knobs.set` maps to the `knobs:set` scope. Both are denied, and so is every other policy-gated method: `session/send`, `app/create_session`, `sub/subscribe`, and so on.
- Two things still get through for an authenticated caller:
  - Methods declared `auth: { required: false }` skip policy (gateway README, "What scope a method requires").
  - The bootstrap methods `initialize`, `ping` and `_extensions/list` never reach the authorizer.
- Unauthenticated callers (no `AuthSource` configured, the local caller) are allowed, subject to the same-principal target rule.
- **Test:** `packages/gateway/src/__tests__/identity-scoped-dispatch.spec.ts:129-142` ("the default unconfigured authorizer denies an authenticated principal — same as the wire").
- **Practical consequence:** configuring an `AuthSource` without an `authorizer` locks every authenticated user out of nearly the whole API (ledger B14).
