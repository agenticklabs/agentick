# Supporting the latest MCP: requirements, gap, and what it means for the core

Status: research, 2026-10-01. Not committed. Nothing here is built or changed. Working tree of
`feat/crossings` read as-is. Companion to `waiting-requests.md` (same date), which this document
agrees with and does not repeat in detail.

## 1. The problem in five lines

1. The current MCP revision is `2026-07-28`. It is a different protocol from `2025-11-25`: no
   handshake, no sessions, no server-to-client requests, a required `resultType` on every result.
2. agentick's `packages/mcp` is built on `@modelcontextprotocol/sdk ^1.29.0`
   (`packages/mcp/package.json:141`). That package line, up to today's `1.31.0`, speaks
   `2025-11-25` at most. agentick cannot send or receive a single `2026-07-28` message.
3. The official TypeScript SDK for the new revision is a set of split packages, stable since
   2026-07-27 (`@modelcontextprotocol/server` / `client` 2.2.0 today). Nothing blocks the migration
   except one piece: server-side Tasks has no SDK runtime.
4. The hard part is not the dependency swap. It is that the new protocol has no place to park a
   waiting function: a tool that asks a question must either be re-run from scratch with the answer,
   or become a durable task. agentick's `ctx.elicit` parks a fiber and waits.
5. That forces a decision that is bigger than MCP: what a "tool that waits for input" is in
   agentick, and whether agentick's own wire should speak the same shape.

---

## 2. The latest specification and SDK status

### 2.1 Status, verified 2026-10-01

| Item                                               | State                                                                                                                                                                                                                          | How verified                                                    |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| Current spec revision                              | **`2026-07-28`**, marked "Current"; no newer draft listed                                                                                                                                                                      | modelcontextprotocol.io/specification/versioning                |
| Previous revision                                  | `2025-11-25`, Final                                                                                                                                                                                                            | same                                                            |
| `@modelcontextprotocol/sdk` (monolith)             | `1.31.0`, published 2026-09-28. `LATEST_PROTOCOL_VERSION = "2025-11-25"`; supported list `2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05, 2024-10-07`. **Cannot speak 2026-07-28.**                                            | downloaded the tarball to the scratchpad and read the constants |
| `@modelcontextprotocol/server`, `/client`, `/core` | `2.2.0`, 2026-09-28. Line history: alpha 2026-04-01, beta 2026-06-30, **`2.0.0` stable 2026-07-27**, `2.1.0` 2026-09-23                                                                                                        | `npm view … time`                                               |
| `@modelcontextprotocol/node`, `/express`, `/hono`  | `2.1.0`, `2.0.1`, `2.0.1`                                                                                                                                                                                                      | `npm view`                                                      |
| Server README                                      | "**v2 is the stable release line**, implementing the 2026-07-28 MCP spec"                                                                                                                                                      | tarball README line 7                                           |
| `@modelcontextprotocol/ext-tasks`                  | **`0.2.2`** (2026-09-30), first published 2026-09-17. Pre-1.0. Entry points: `/client` (requester, both eras), `/receiver` (2025-11-25 only), `/core`, `/core/v1`, `/core/v2` (schemas). **No 2026 server-side task runtime.** | tarball README and `dist/` layout                               |
| SDK v2 Tasks runtime                               | **None for 2026.** The server types say: "Task methods are 2025-11-25 wire vocabulary with no SDK runtime … the typed method surface — `request()`, `setRequestHandler()`, `ctx.mcpReq.send()` — does not offer them"          | `server@2.2.0` `createMcpHandler-*.d.mts:723-732`               |
| Runtime requirements                               | Node `>=20`; `zod ^4.2.0` (agentick root pins `zod ^4.1.13`, a compatible caret range)                                                                                                                                         | package.json of each tarball; `package.json:68`                 |

### 2.2 What changed, and what each side must do

Normative text is quoted from the 2026-07-28 spec pages listed in §8. "Client" = the party calling
tools; "server" = the party exposing them.

| Area                                        | What the spec now says                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Client must                                                                                                                                                                                                                                                                                                             | Server must                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Sessions**                                | `Mcp-Session-Id` and protocol-level sessions are removed. "Servers that need cross-call state use explicit, server-minted handles passed as ordinary tool arguments."                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Not rely on a session.                                                                                                                                                                                                                                                                                                  | Not mint session ids. Ignore an `Mcp-Session-Id` header from old clients. Answer HTTP GET/DELETE with 405 if only the new revision is served.                                                                                                                                                                                                                                                                                  |
| **Handshake**                               | `initialize` / `notifications/initialized` removed. Every request carries `io.modelcontextprotocol/protocolVersion` and `…/clientCapabilities` in `_meta`; `…/clientInfo` SHOULD be sent.                                                                                                                                                                                                                                                                                                                                                                                                                                    | Send version + capabilities on **every** request.                                                                                                                                                                                                                                                                       | Read them per request. Reject an unsupported version with `UnsupportedProtocolVersionError` (`-32022`, HTTP 400). SHOULD put `…/serverInfo` in each result's `_meta`.                                                                                                                                                                                                                                                          |
| **Discovery**                               | `server/discover` is mandatory: versions, capabilities, identity.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | MAY call it first; also the probe for era detection.                                                                                                                                                                                                                                                                    | MUST implement it.                                                                                                                                                                                                                                                                                                                                                                                                             |
| **HTTP transport**                          | One POST endpoint. Each request gets a JSON body or an SSE stream scoped to that request. No GET stream. No resumability ("A broken response stream loses the in-flight request; clients MUST re-issue it as a new request with a new request ID").                                                                                                                                                                                                                                                                                                                                                                          | POST everything; accept JSON and SSE; send `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` (tool name / resource URI / prompt name) headers; mirror `x-mcp-header`-annotated tool arguments into `Mcp-Param-*` headers, Base64-sentinel-encoded where needed; drop tools whose `x-mcp-header` annotations are invalid. | Validate `Origin`; validate headers against the body, reject mismatches with HTTP 400 and `-32020` (`HeaderMismatch`).                                                                                                                                                                                                                                                                                                         |
| **Asking the client mid-request (MRTR)**    | Server-to-client requests (`elicitation/create`, `sampling/createMessage`, `roots/list`) are no longer sent. The server **returns** `resultType: "input_required"` with `inputRequests` (keyed map of requests) and/or `requestState` (opaque string). "This terminates the original request." The client re-sends the original request with a **new id**, `inputResponses` (same keys) and the `requestState` echoed byte-for-byte. Only `tools/call`, `prompts/get`, `resources/read` may return it. "The server processing the retry does not need any information beyond what is directly present in the retry request." | Fulfil `inputRequests`, retry with new id, echo `requestState` exactly, never reuse it on a parallel request.                                                                                                                                                                                                           | Treat `requestState` as attacker-controlled; integrity-protect it (HMAC/AEAD) whenever it affects authorization, resource access or business logic, and reject failures. SHOULD bind principal, short expiry, method + params digest. Single-use, if needed, MUST be enforced server-side. MUST NOT ask for a capability the client did not declare. "MUST NOT assume that clients will fulfill the `inputRequests` or retry." |
| **Tasks**                                   | Moved out of core into the official extension `io.modelcontextprotocol/tasks`. A server may return `CreateTaskResult` (`resultType: "task"`) from `tools/call` without per-request opt-in. Statuses `working`, `input_required`, `completed`, `failed`, `cancelled`. `tasks/get` polls (returns `inputRequests` when `input_required`, `result` when completed, `error` when failed, optional `pollIntervalMs`). `tasks/update` delivers `inputResponses`. `tasks/cancel` is cooperative. `tasks/list` and the blocking `tasks/result` are gone. Optional `notifications/tasks` via `subscriptions/listen` with `taskIds`.   | Declare the extension to receive tasks; "MUST be prepared to handle either `CallToolResult` or `CreateTaskResult`"; poll until terminal; put `taskId` in `Mcp-Name` for `tasks/*` on HTTP.                                                                                                                              | "MUST NOT return `CreateTaskResult` until the task is durably created — that is, until a `tasks/get` for the returned `taskId` would resolve"; MUST NOT return one to a client that did not declare the extension; task ids MUST be unguessable; authenticate and authorize every task request.                                                                                                                                |
| **Cancellation**                            | HTTP: "Closing the SSE response stream MUST be treated by the server as cancellation of that request." stdio: `notifications/cancelled`. Servers send `notifications/cancelled` only to end a `subscriptions/listen`.                                                                                                                                                                                                                                                                                                                                                                                                        | Close the stream (HTTP) or notify (stdio); SHOULD time out every request.                                                                                                                                                                                                                                               | Stop work, send nothing further for it.                                                                                                                                                                                                                                                                                                                                                                                        |
| **Progress**                                | `notifications/progress` flows only on the response stream of the request it relates to.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Supply `progressToken`; read progress on that stream.                                                                                                                                                                                                                                                                   | Emit on the request's stream (SSE).                                                                                                                                                                                                                                                                                                                                                                                            |
| **Change notifications**                    | `subscriptions/listen` replaces the GET stream and `resources/subscribe` / `unsubscribe`. Client opts in per type (`toolsListChanged`, `promptsListChanged`, `resourcesListChanged`, `resourceSubscriptions: [uri…]`); first message is `notifications/subscriptions/acknowledged`; every notification is tagged with `io.modelcontextprotocol/subscriptionId`.                                                                                                                                                                                                                                                              | Open a listen stream for what it wants; re-listen after reconnect ("the server holds no subscription state across reconnections" on stdio).                                                                                                                                                                             | Send only types the client asked for; ack first; SHOULD answer the listen request to signal a graceful end.                                                                                                                                                                                                                                                                                                                    |
| **Removed**                                 | `ping`, `logging/setLevel` (log level now per request in `_meta`, and "servers MUST NOT emit `notifications/message` for requests that did not include this field"), `notifications/roots/list_changed`, `elicitationId` and `notifications/elicitation/complete`.                                                                                                                                                                                                                                                                                                                                                           | —                                                                                                                                                                                                                                                                                                                       | —                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Deprecated** (≥ 12 months before removal) | Roots, Sampling, Logging; OAuth Dynamic Client Registration in favour of Client ID Metadata Documents; the old HTTP+SSE transport.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | New implementations should not adopt them.                                                                                                                                                                                                                                                                              | Same.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Results**                                 | `resultType` required on every result (`"complete"` / `"input_required"`, extensions add `"task"`); results from older servers without it are `"complete"`. `CacheableResult`: `ttlMs` + `cacheScope` required on `tools/list`, `prompts/list`, `resources/list`, `resources/read`, `resources/templates/list`. Tools SHOULD list in deterministic order. Resource-not-found is `-32602`.                                                                                                                                                                                                                                    | Treat missing `resultType` as complete only for old-era peers.                                                                                                                                                                                                                                                          | Stamp `resultType`, `ttlMs`, `cacheScope`.                                                                                                                                                                                                                                                                                                                                                                                     |
| **Tool schemas and output**                 | `inputSchema` / `outputSchema` may use any JSON Schema 2020-12 keyword, with `$ref` resolution rules and composition bounds; `structuredContent` may be any JSON value.                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Resolve `$ref` within bounds.                                                                                                                                                                                                                                                                                           | —                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Authorization**                           | Clients MUST validate a present `iss` in the authorization response (RFC 9207); MUST key persisted client credentials by issuer and re-register when the issuer changes; MUST send `application_type` in DCR. DCR deprecated for Client ID Metadata Documents.                                                                                                                                                                                                                                                                                                                                                               | All of the above.                                                                                                                                                                                                                                                                                                       | Authorization server SHOULD send `iss`.                                                                                                                                                                                                                                                                                                                                                                                        |
| **Other**                                   | `extensions` field on both capability objects; W3C trace context (`traceparent`, `tracestate`, `baggage`) in `_meta`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | —                                                                                                                                                                                                                                                                                                                       | —                                                                                                                                                                                                                                                                                                                                                                                                                              |

**The one design fact to carry forward (high confidence):** in core MCP 2026 there are exactly two
ways a server can wait for an answer: (1) give up the request and be re-run with the answer
(MRTR, mandatory for any client), or (2) hand back a durable task and keep the work alive
server-side (Tasks, only for clients that declared the extension). There is no third way. The
spec's design note (SEP-2322) calls tools of the first kind _ephemeral_ ("the vast majority") and
of the second kind _persistent_, and gives "accessing an agent" as a persistent example.

### 2.3 What the SDK v2 provides, and what an integrating framework still builds

| Concern                    | SDK v2 gives                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Framework must still build                                                                                                              |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP serving               | `createMcpHandler(factory, { legacy: 'stateless' \| 'reject', responseMode, bus, maxSubscriptions, keepAliveMs, maxRequestBodySize })` → `{ fetch, close, notify, bus }`; `toNodeHandler` in `@modelcontextprotocol/node`; header ladder (`Mcp-Method`, `Mcp-Name`, `Mcp-Param-*`), version classification, `server/discover`, `resultType` and cache-hint stamping                                                                                                                                   | Mounting under the gateway; auth in front; mapping its `factory` to agentick's per-request projection                                   |
| 2025 clients               | `legacy: 'stateless'` serves each 2025 request from a fresh instance **without sessions** (GET/DELETE answered 405). For sessionful 2025 serving, route with `isLegacyRequest` in front of a `legacy: 'reject'` handler                                                                                                                                                                                                                                                                               | Decide whether 2025 session features (GET stream, `resources/subscribe`, resumability) survive                                          |
| stdio                      | `serveStdio(() => buildServer(), { legacy })`                                                                                                                                                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                       |
| Asking the client          | Handler returns `inputRequired({ inputRequests })`; re-entry reads `ctx.mcpReq.inputResponses` via `acceptedContent(…)` / `inputResponse(…)`; **"Handlers re-run from scratch on each retry"**; responses "never accumulate"                                                                                                                                                                                                                                                                          | Turning agentick's await-style `ctx.elicit` into this (§5, §6)                                                                          |
| 2025 shim                  | `ServerOptions.inputRequired.legacyShim` (default on, `maxRounds` 8, `roundTimeoutMs` 600 000): on a 2025 connection an `inputRequired(...)` return is converted into real server→client requests and the handler is re-entered — one handler, both eras                                                                                                                                                                                                                                              | —                                                                                                                                       |
| `requestState`             | `createRequestStateCodec({ key, ttlSeconds?, bind? })` → `{ mint, verify }` (HMAC-SHA256); `ServerOptions.requestState.verify` runs before the handler; "without a configured … verify hook, `ctx.mcpReq.requestState()` returns the raw, unverified string"                                                                                                                                                                                                                                          | Key custody; choosing what to bind (principal, method + args digest)                                                                    |
| Push APIs on 2026 requests | `ctx.mcpReq.elicitInput()`, `requestSampling()`, instance `createMessage()` / `elicitInput()` / `listRoots()` / `ping()` and `throw UrlElicitationRequiredError` **fail with typed errors**                                                                                                                                                                                                                                                                                                           | Rewrite every call site that uses them                                                                                                  |
| Change notifications       | `subscriptions/listen` served; pluggable `ServerEventBus` (in-memory default; "multi-process deployments supply their own implementation over their pub/sub backend"); `handler.notify.{toolsChanged, promptsChanged, resourcesChanged, resourceUpdated(uri)}`                                                                                                                                                                                                                                        | A `ServerEventBus` adapter over agentick's bus                                                                                          |
| Client                     | `new Client(info, { versionNegotiation: { mode: 'auto' \| { pin } } })` (probe with `server/discover`, fall back to `initialize`); **auto-fulfils `input_required`** through the handlers registered with `setRequestHandler('elicitation/create' \| 'sampling/createMessage' \| 'roots/list', …)` and retries up to `maxRounds` (10); manual mode `inputRequired: { autoFulfill: false }`; `ClientOptions.listChanged` auto-opens listen streams; `client.listen(filter)`; `client.getProtocolEra()` | Routing each in-call ask to the right agentick session/elicitation                                                                      |
| OAuth (client)             | PKCE, discovery, refresh; `clientMetadataUrl` (CIMD) — present even in `sdk@1.31.0`; `application_type` defaulting per SEP-837                                                                                                                                                                                                                                                                                                                                                                        | Credential storage keyed by issuer                                                                                                      |
| Tasks                      | **Server: nothing for 2026.** Client: `@modelcontextprotocol/ext-tasks/client` 0.2.x, which for a 2026 server "additionally requires `rawDispatch` and `v2RequestFraming`"                                                                                                                                                                                                                                                                                                                            | Entire server side of the Tasks extension (`tasks/get`, `tasks/update`, `tasks/cancel`, durability, routing) via custom-method handlers |

---

## 3. agentick today against the spec

### 3.1 Client side — agentick consuming MCP servers (`withMCP`)

| Spec area                | Verdict vs 2026-07-28                                                                                                                                                                                                                                                           | Evidence                                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Protocol version         | **Incompatible.** SDK 1.x client always does the `initialize` handshake; no `versionNegotiation`                                                                                                                                                                                | `client/harness.ts:1559` (`new Client(...)` with only `capabilities`)                                                      |
| Era labels               | **Misleading.** The type claims `2026-07-28` as "current official, and what canonical mirrors"; the passthrough codec is labelled with it; README and package description say "draft / 2025-11-25"                                                                              | `client/types.ts:51,66`; `client/era-codec.ts:60,108`; `package.json:4`; `README.md:8`                                     |
| Era codec                | **Partial / nominal.** One passthrough codec for every era; only `decodeTool` exists                                                                                                                                                                                            | `client/era-codec.ts:59-90`, `selectCodec` below it                                                                        |
| Transports               | 2025-era stdio + streamable HTTP via SDK 1.x; no `Mcp-Method` / `Mcp-Name` / `Mcp-Param-*` emission (SDK 1.x does not do it)                                                                                                                                                    | `integration/transport-factory.ts`, `integration/http-transport.ts`                                                        |
| Elicitation from server  | **Have for 2025** (server→client request handler bridged into the elicitation harness via inbox). **Missing for 2026** (no `input_required` handling). The bridge logic is reusable: SDK v2's auto-fulfil calls the same kind of handler                                        | `client/harness.ts:1571-1584`; `client/elicit-bridge.ts:111`, URL mode `:164-169` (emits `elicitationId`, removed in 2026) |
| Sampling                 | Adopter handler passthrough only; deprecated in 2026                                                                                                                                                                                                                            | `client/harness.ts:1633-1638`                                                                                              |
| Roots                    | Have (2025), including `list_changed`; deprecated in 2026 and `roots/list_changed` removed                                                                                                                                                                                      | `client/harness.ts:1642-1646`, `:1417-1425`                                                                                |
| Tasks                    | 2025-11-25 experimental task wire: task-augmented `tools/call`, `tasks/get`, `tasks/result`, `notifications/tasks/status` (`callToolAsTask`, `taskNotifications`, `getTask`). **Incompatible** with the 2026 extension (no `tasks/update`, polling model, `resultType: "task"`) | `client/harness.ts:964-1060`, `:1588-1594`; `wire/task-codec.ts`; `integration/task-bridge.ts:97`                          |
| Remote task → local task | **Have (shape).** `taskSupport: required/optional` tools submit through `ctx.tasks` and run the remote task as local task work                                                                                                                                                  | `integration/with-mcp.ts:664-680`, `:738-751`                                                                              |
| Cancellation             | **Missing** (any era). `callTool` passes no `AbortSignal` to the SDK; an agentick abort does not cancel the remote call                                                                                                                                                         | `client/harness.ts:947-961` (only `name`, `arguments`)                                                                     |
| Progress                 | **Missing for ordinary calls.** No `progressToken` sent; inbound progress is kept only when it carries a related-task id, otherwise dropped                                                                                                                                     | `client/harness.ts:1595-1600` (`if (taskId === null) return;`)                                                             |
| Change notifications     | 2025 `list_changed` notifications handled; **no resource subscriptions on the client side**; no `subscriptions/listen`                                                                                                                                                          | `client/harness.ts:1616-1624`; no `subscribeResource` call in `integration/resource-surface.ts`                            |
| Logging                  | `logging/setLevel` command (removed in 2026)                                                                                                                                                                                                                                    | `client/harness.ts:1388-1396`                                                                                              |
| Tool output              | `structuredContent`, `_meta`, `isError` carried through to the dispatch result                                                                                                                                                                                                  | `integration/with-mcp.ts:683-691`; `integration/content-mapper.ts`                                                         |
| OAuth                    | SDK 1.x flow; credentials via the credentials harness keyed by `serverId` + field (overridable `credentialKey`), **not by issuer**; DCR only — no `clientMetadataUrl` (CIMD) option exposed although the SDK supports it                                                        | `oauth/provider.ts:58,82`; `oauth/default-provider.ts:174-207`; `integration/with-mcp.ts:789-791`                          |
| Connection model         | One `McpClientHarness` (one connection) per session per server. The stated reason is that sessions, OAuth and inbound elicitation are bound to the connection                                                                                                                   | `integration/with-mcp.ts:9-17`, `:779-795`; `client/elicit-bridge.ts` header                                               |

### 3.2 Server side — agentick exposing itself as an MCP server

| Spec area                           | Verdict vs 2026-07-28                                                                                                                                                                                                                                                        | Evidence                                                                    |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| SDK surface                         | SDK 1.x low-level `Server` + `StreamableHTTPServerTransport` / stdio; one SDK `Server` per connection                                                                                                                                                                        | `server/harness.ts:53`, `:1199`; `server/transports/http.ts:69`, `:618`     |
| HTTP sessions                       | **Incompatible.** The transport is a session router: `initialize` mints a session, subsequent requests route by `Mcp-Session-Id`, GET stream, DELETE, idle sweep                                                                                                             | `server/transports/http.ts:6-24`, `:409`, `:535-580`, `:618-632`            |
| Resumability                        | Opt-in `eventStore` (removed in 2026; valid for 2025 clients)                                                                                                                                                                                                                | `server/transports/http.ts:174`, `:632`; `server/transports/event-store.ts` |
| Handshake / discover                | `initialize` capability object only; **no `server/discover`**                                                                                                                                                                                                                | `server/protocol/lifecycle.ts:2,39`                                         |
| Header validation                   | **Missing** (`Mcp-Method`, `Mcp-Name`, `Mcp-Param-*`)                                                                                                                                                                                                                        | no hits in `server/transports/http.ts`                                      |
| `resultType`, `ttlMs`, `cacheScope` | **Missing.** Repo-wide search finds no `resultType` emission                                                                                                                                                                                                                 | grep of `packages/`                                                         |
| Per-request client identity         | **Incompatible.** The handler ctx reads `clientInfo`, `clientCapabilities` and `clientRoots` captured from the connection's `initialize`; `ctx.mcp.connectionId` assumes a connection                                                                                        | `server/harness.ts:917-939`; `spec/src/data/tool-handler.ts:278-329`        |
| `tools/call`                        | Have (2025): crossing op with guards, sanitizer, `isError`, `structuredContent`, `_meta`                                                                                                                                                                                     | `server/projection/tools.ts:207-330`                                        |
| Cancellation                        | **Have** in shape: the SDK's per-request signal becomes `ctx.signal` (fires on `notifications/cancelled` and connection close)                                                                                                                                               | `server/projection/tools.ts:220`; `server/harness.ts:889`                   |
| Progress                            | **Have**: client `progressToken` → `ctx.progress` → bus → `notifications/progress`                                                                                                                                                                                           | `server/projection/tools.ts:212-225`; `server/harness.ts:900-909`           |
| Elicitation to client               | **Have for 2025; incompatible with 2026.** Pushes `elicitation/create` via `sdkServer.request(...)` and awaits; URL mode sends `elicitationId`                                                                                                                               | `server/projection/elicitation.ts:120`, `:135-143`                          |
| Roots ingestion                     | Pulls `roots/list` after `initialize`, re-pulls on `list_changed` — both gone in 2026                                                                                                                                                                                        | `server/projection/roots.ts:5-15`                                           |
| Logging                             | `logging/setLevel` handler (removed in 2026; level now per request)                                                                                                                                                                                                          | `server/projection/logging.ts:86`                                           |
| Resources                           | list / read / templates; **`resources/subscribe` / `unsubscribe` + `sendResourceUpdated`** (replaced by `subscriptions/listen`)                                                                                                                                              | `server/projection/resources.ts:187-215`                                    |
| Tasks                               | 2025-11-25 wire: handler returning a `TaskHandle` → `CreateTaskResult`; `tasks/get`, `tasks/result`, `tasks/cancel`, `tasks/list`; `notifications/tasks/status`. **Incompatible** with the 2026 extension (no `tasks/update`, `tasks/list` removed, no `resultType: "task"`) | `server/projection/tools.ts:268-285`; `server/projection/tasks.ts:224-278`  |
| Task durability                     | **Missing.** The server's `TasksHarness` is constructed without a store (in-memory) and the handle registry is in-process; 2026 requires durable creation before responding and cross-instance reachability                                                                  | `server/harness.ts:452`; `server/projection/tasks.ts` header                |
| Sampling (server asking client)     | Not wired (deprecated anyway)                                                                                                                                                                                                                                                | `docs/proposals/v2/mcp-parity.md` §4                                        |
| Auth                                | Bearer / protected-resource metadata / `WWW-Authenticate` / role-based authz pipeline; unaffected by the revision except header rules                                                                                                                                        | `server/security/*`                                                         |
| Gateway mounting                    | `createGateway({ mcpServers })` is described as "stubbed via the augment slot"; `mcp://gateway/<name>` direct projection is designed, not found implemented                                                                                                                  | `server/README.md` "Two deployment modes"; `server/harness.ts:534`          |

### 3.3 Summary

- Era-independent defects worth fixing now: client cancellation and client progress.
- Everything else that touches the wire is either 2025-only (sessions, GET stream, subscribe,
  setLevel, roots notifications, push elicitation, 2025 tasks) or missing for 2026 (discover,
  headers, `resultType`, cache hints, MRTR, Tasks extension, listen).
- `waiting-requests.md` §3.3 already established that the durable pending-request layer in
  `BaseHarness` has no caller and no MCP code emits `input_required`. Confirmed: the only hits for
  `inputRequests` / `requestState` outside tests are in `spec/src/protocol/pending-request-store.ts`.

---

## 4. The work, ordered

Import sites to migrate: 57 `@modelcontextprotocol/sdk` imports in `packages/mcp/src` excluding
tests (29 of them `types.js`), 133 including tests. Only `packages/mcp` depends on the SDK.

### 4.1 Can be done now (no external blocker)

1. **Say the truth in the labels.** `McpSpecEra` and the passthrough codec claim `2026-07-28`; the
   README claims `draft`; the code speaks `2025-11-25`. Make all three say "speaks 2025-11-25"
   until step 4 lands. Small. (`client/types.ts:51,66`, `client/era-codec.ts:60`, `README.md:8`,
   `package.json:4`.)
2. **Client cancellation and progress, era-independent.** Thread the dispatch `ctx.signal` into the
   MCP request and send a `progressToken`, forwarding progress to `ctx.progress`. Needed in both
   eras; in 2026 HTTP, cancellation is simply closing the request.
3. **Delete the unused durable waiting-request layer** (`waiting-requests.md` Option A). The SDK
   ships the `requestState` codec and verify hook; the server-side store is the opposite of what
   MRTR wants (§6.4).
4. **Swap the SDK** to `@modelcontextprotocol/client` + `server` + `node`. This is the step that
   makes 2026 possible at all. Sub-steps, in order:
   1. Client: `versionNegotiation: { mode: 'auto' }`; register the existing elicitation bridge as
      the `elicitation/create` handler the SDK auto-fulfils; keep sampling/roots handlers behind
      their existing options (deprecated, do not extend); `client.listen(...)` replaces the
      list-changed handlers and adds resource subscriptions; read `getProtocolEra()` instead of the
      handshake's `protocolVersion`; replace `setLoggingLevel` with per-request `_meta` log level.
   2. Client OAuth: expose `clientMetadataUrl` (CIMD) on the provider; key stored client
      credentials by issuer, not only by server id (spec MUST); verify the SDK's `iss` check is on.
   3. Server: `createMcpHandler` for HTTP and `serveStdio` for stdio. The SDK supplies discover,
      version checks, header validation, `resultType` and cache-hint stamping. The per-connection
      ctx (`clientInfo`, `clientCapabilities`, `clientRoots`, `connectionId`) becomes per-request,
      read from the request envelope (`ctx.mcpReq.envelope`). A `ServerEventBus` adapter over
      agentick's bus serves `subscriptions/listen` across a cluster.
   4. Server elicitation: rewrite `buildMcpElicit` as an _unwind_ (§5.1): on a 2026 request, an
      unanswered `ctx.elicit` ends the handler with `inputRequired(...)`, answers so far sealed into
      `requestState` with the SDK codec, bound to principal + method + arguments digest; on retry
      the handler re-runs with those answers pre-filled. On 2025 connections the SDK shim turns the
      same return into real requests.
   5. Decide 2025 serving (open question 2): SDK `legacy: 'stateless'` (simple; loses 2025 GET
      stream, `resources/subscribe` and resumability) or keep a sessionful 2025 route behind
      `isLegacyRequest` (keeps them; keeps `server/transports/http.ts`'s router alive for the
      installed base).
5. **Tool contract for re-entry** (core, see §6): a way for a tool to say "safe to re-run before
   its asks". Must land with step 4.4, because without it step 4.4 silently re-runs side effects.

### 4.2 Built by agentick because no SDK runtime exists (not blocked, but unsupported upstream)

6. **Server-side Tasks extension.** `tasks/get`, `tasks/update`, `tasks/cancel` as custom-method
   handlers (the SDK's typed maps exclude `tasks/*`), on top of the `TasksHarness` with a durable
   `TaskStore` and cross-node routing by task id (the `Mcp-Name` header carries `taskId` for
   exactly this). `CreateTaskResult` only after the record is durable and readable from any node;
   only to clients that declared the extension. `input_required` tasks expose their pending asks as
   `inputRequests`; `tasks/update` answers them. Schemas can come from
   `@modelcontextprotocol/ext-tasks/core/v2` — pre-1.0, so pin exactly and expect churn.
7. **Client-side 2026 Tasks.** Either `ext-tasks/client` (0.2.x; needs `rawDispatch` +
   `v2RequestFraming` for 2026 servers) or a small own poller (`tasks/get` with `pollIntervalMs`,
   `tasks/update` when `input_required`). `wire/task-codec.ts` keeps serving 2025 servers.

### 4.3 Do not build

- Sampling, roots, logging, DCR-as-primary: deprecated in the current revision. Keep what exists
  for 2025 peers; add nothing.
- A server-side store of pending MCP asks keyed by a token pointer (the current durable layer):
  MRTR is designed to make it unnecessary, and Tasks already has its store.

### 4.4 Rough size (low confidence, for ordering only)

Steps 1–3: small (step 3 is net-negative, roughly −1,000 lines including tests per
`waiting-requests.md` §6). Step 4: the largest item; most of `server/transports/http.ts` (1,014
lines) is replaced by `createMcpHandler` for the modern path. Step 6: medium, mostly mapping
existing task records onto three verbs plus routing.

---

## 5. Mapping MCP onto agentick primitives

### 5.1 Concept by concept

| MCP concept                                          | agentick primitive                                                                                             | Fit                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client answering a server's ask (agentick as client) | `ctx.elicit` / `ElicitationHarness` via the elicit bridge                                                      | **Clean, and better than today.** In 2026 the ask comes back _in the result of the call that caused it_, so it belongs to the dispatching tool call's own `ctx.elicit`. The fixed per-connection `elicitAddress` (`client/elicit-bridge.ts`) becomes unnecessary for 2026 servers.                                                                                                                                                                                         |
| Server asking the client (agentick as server)        | `ctx.elicit` inside a tool handler                                                                             | **Fights.** agentick's elicit awaits a live answer while the handler's fiber stays parked. MRTR ends the request; the only continuation is "run the handler again with the answer". Needs either re-entry (handler re-run, asks answered from a memo) or promotion to a task.                                                                                                                                                                                              |
| `inputRequests` keys                                 | Nothing today. Asks are identified by a fresh `req:<ulid>` correlation id per ask (`waiting-requests.md` §3.1) | **Gap.** Re-entry needs an ask identity that is stable across runs: a key the tool chooses (`ctx.elicit.confirm("delete", …)`) or a derived one. Positional keys were rejected by ADR 109; a named key is the safe form.                                                                                                                                                                                                                                                   |
| `requestState`                                       | The unused `RequestStateCodec` in `BaseHarness`                                                                | **Wrong layer, wrong content.** It encrypts a _pointer_ to a server-side record. MRTR wants the _answers_ (or a handler's own state) inside the token, sealed with the SDK codec at the MCP edge.                                                                                                                                                                                                                                                                          |
| MCP Tasks                                            | `TasksHarness`, `TaskRecord`, `TaskStore` (Postgres adapter), `awaitingInput`                                  | **Clean.** Same five statuses (agentick adds `interrupted`, which has no wire form — it has to be projected onto one of the five; `failed` is the plausible choice, a judgement, not spec text). `awaitingInput` already flips `working → input_required → working` (`tasks/src/executor.ts:68-81`). Missing: exposing the task's pending asks as `inputRequests` and accepting `tasks/update` as the answer path; durable creation before reply; node routing by task id. |
| Task asks today                                      | ADR 69 escalation: a task's `ctx.elicit` is escalated up to the owning session's elicitation                   | **Partial fit.** Over MCP the human is on the _MCP client_, not on an agentick session. A task served over MCP must hold its asks on the task (answered by `tasks/update`) instead of escalating to a session. The ask must know who to ask — the crossing that owns it.                                                                                                                                                                                                   |
| Agent served as a tool                               | A session or a delegated sub-agent (ADR 115: sub-agents are tasks)                                             | **Clean, by the spec's own words**: agents are persistent tools → Tasks. A session behind a task: status ↔ status, pending asks ↔ `inputRequests`, answer ↔ `tasks/update`, abort ↔ `tasks/cancel`.                                                                                                                                                                                                                                                                        |
| Sampling                                             | Model executor                                                                                                 | **Do not map.** Deprecated; current decision (no native sampling) stands.                                                                                                                                                                                                                                                                                                                                                                                                  |
| Progress                                             | `ctx.progress` (callable, token-based)                                                                         | **Clean.** Server side already correct; client side needs the token and the forwarding (§4.1 step 2).                                                                                                                                                                                                                                                                                                                                                                      |
| Cancellation                                         | `ctx.signal`, Owner interruption                                                                               | **Clean.** "Close the stream" = the SDK's per-request signal = `ctx.signal`. For tasks, `tasks/cancel` = the existing address-routed task cancel.                                                                                                                                                                                                                                                                                                                          |
| Resources + `subscriptions/listen`                   | Resources harness; agentick bus                                                                                | **Clean.** A listen stream is a filtered bus subscription; the SDK's `ServerEventBus` seam is where agentick's bus plugs in. Cluster fan-out follows the bus hierarchy, not a per-connection list.                                                                                                                                                                                                                                                                         |
| Per-request client identity                          | `ctx.mcp` facet                                                                                                | **Needs reshaping.** `connectionId`, `connectedAt`, `clientInfo`, `clientCapabilities` per connection → per request. Roots are no longer pulled.                                                                                                                                                                                                                                                                                                                           |
| Auth                                                 | Credentials harness (token storage), server security pipeline                                                  | **Mostly clean.** Storage key must include the issuer; CIMD instead of DCR. Server pipeline unaffected.                                                                                                                                                                                                                                                                                                                                                                    |
| Sessions (`Mcp-Session-Id`)                          | agentick sessions                                                                                              | **No mapping any more.** Cross-call state in MCP 2026 is "server-minted handles passed as ordinary tool arguments" — in agentick terms, a session id or task id the model passes back.                                                                                                                                                                                                                                                                                     |

### 5.2 Where the models fight, stated plainly

1. **Parked fiber vs re-run.** The single real conflict. Everything else is shape.
2. **Ask identity.** agentick asks are anonymous one-shot correlations; MRTR needs keys stable
   across re-runs.
3. **Who answers.** agentick routes asks to _a session's human_; over MCP the asker is the
   _requesting client_, per request. The ask's owner must be the crossing, not the session.
4. **Connection-scoped state.** agentick's server harness and client harness both lean on "one
   connection = one context". 2026 removes the connection as a protocol concept.

---

## 6. Consequences for the core framework

### 6.1 Facts that drive the decision (each verified above)

- In core MCP 2026, a server that needs input either ends the request and is re-run (mandatory
  path, works with every client), or returns a durable task (only for clients that declared the
  Tasks extension).
- The SDK's own programming model for the mandatory path is "handlers re-run from scratch", with
  answers delivered per round and not accumulated.
- agentick already has: a live ask registry (works), a durable task record with the right statuses
  (works), an escalation chain to a session's human (works for agentick clients only), ADR 109's
  "memoize completed operations, re-drive the rest" for durability (proposed), and an unused
  durable pending-ask store.
- agentick's own wire answers asks with two near-identical verbs
  (`session/respond_to_elicitation`, `session/respond_to_tool_call`,
  `gateway/src/wire/session-extension.ts:372,429`) and four copies of the delivery code
  (`waiting-requests.md` §3.1).
- agentick sessions are stateful by construction; a session cannot be re-run from scratch cheaply
  (model calls are non-deterministic; ADR 109 memoizes them instead).

### 6.2 The decision the facts force

"A tool that waits for input" needs a definition that survives three hosts: in-process (fiber can
park), agentick's wire (session holds state; fiber can park while the session lives), and MCP 2026
(fiber cannot park unless the tool became a task). Three coherent directions:

### Direction A — Keep the core; adapt only at the MCP edge

Keep `ctx.elicit` as an await. On MCP 2026, a tool that might ask is always served as a Task
(fiber parks server-side); tools that never ask are served plainly. No re-entry anywhere.

- For: no change to the tool contract or to agentick's wire; reuses the task harness as is.
- Against: **a tool that asks becomes unusable for any 2026 client that did not declare the Tasks
  extension** — the spec forbids returning a task to it, and MRTR is the only other way. Every
  asking tool also pays a durable task record and cross-node routing, which the spec intended only
  for long-running work. Two ask shapes (agentick's and MCP's) remain.
- Confidence this is sufficient: **low**. It fails the mandatory path.

### Direction B — Re-entry everywhere

Make the MCP model the core model: asks are keyed; a handler that asks ends, and is re-run with
answers, in every host — including in-process and over agentick's wire. No parked fibers, so no
waiting state to lose on restart; ADR 109 re-drive and MRTR become one mechanism.

- For: one semantics; horizontally scalable by construction; durability falls out (the answer memo
  is the only state); deletes the live registry's reason to exist for tools.
- Against: every tool must be re-run-safe before its asks — a contract on all tool authors, most
  of whom never serve MCP. Re-running is wasteful locally where parking is free. It does not fit
  sessions at all: a model turn is not re-runnable, so sessions and sub-agents would still need
  the task path. It would be two models anyway, with a worse local experience.
- Confidence this is right for agentick: **low**.

### Direction C — The ask is data; where the continuation lives is the host's choice (recommended)

1. **An ask is a keyed, serializable request**, the same shape as an MCP `inputRequests` entry:
   `{ key, kind: "form" | "url" | "confirm" | "client-tool" …, payload }`. An answer is
   `{ key, response }`. `ctx.elicit.*` takes (or derives from its name argument) a stable key.
2. **`ctx.elicit` checks an answer memo first.** The host seeds it: empty in-process; the
   decoded answers on an MCP 2026 retry; the task's recorded answers after a re-drive.
3. **The host decides what an unanswered ask does** — one seam on the crossing, not a setting
   (the "seam over setting" rule):
   - _park_: register in the live registry and wait (in-process, agentick wire, MCP 2025 via the
     SDK shim, and inside tasks);
   - _unwind_: end the handler with the pending asks (MCP 2026 ephemeral); the MCP projection
     returns `inputRequired`, sealing answers-so-far into `requestState` with the SDK codec;
   - _promote_: become a task and park there (MCP 2026 when the client declared Tasks and the tool
     is long-running or not re-run-safe; ADR 115's lazy promotion, applied at the MCP edge).
4. **Re-run safety is declared, not assumed.** Reuse what MCP already has: a tool whose
   annotations say `readOnlyHint` or `idempotentHint` may be unwound; any other asking tool is
   promoted if the client allows tasks, otherwise fails with a typed "requires a Tasks-capable
   client" result. No new annotation is needed (moderate confidence that the two hints are an
   adequate proxy; `idempotentHint` means "repeated calls with the same arguments have no
   additional effect", which is exactly the precondition).
5. **Sessions and tasks stay stateful.** They are SEP-2322's persistent tools. Served over MCP,
   a session or sub-agent is a Task.
6. **agentick's own wire adopts the Tasks _shape_, not MRTR.** One answer verb carrying keyed
   responses (`session/answer { sessionId, responses: { key: … } }` or the same on a task id),
   and the session/task status read carries its pending asks as a keyed map. That replaces
   `respond_to_elicitation` + `respond_to_tool_call`, and makes "project a session as an MCP Task"
   a near-identity mapping: session status ↔ task status, pending asks ↔ `inputRequests`,
   `session/answer` ↔ `tasks/update`, abort ↔ `tasks/cancel`, session status channel ↔
   `notifications/tasks`. One model, two transports.
7. **The asker is the crossing.** An ask belongs to the crossing that started the work (an MCP
   request, a session turn, a task). ADR 69 escalation stays for agentick-to-agentick nesting; at
   an MCP boundary the escalation stops at the MCP crossing instead of climbing to a session.

- For: meets the mandatory MCP path and the Tasks path; no contract change for tools that never
  serve MCP or never ask; reuses the live registry, the task store and ADR 115 promotion; deletes
  the durable pending-ask layer; collapses the wire's two answer verbs into one; gives the gateway a
  direct way to serve agents over MCP.
- Against: a new concept (ask keys) touches the elicitation harness, the tool executor's
  client-tool path and the wire; unwinding re-runs handler code before the ask, so a tool marked
  idempotent that is not will double its effects (the same residual ADR 109 accepts); answers ride
  inside `requestState`, so token size grows with the number of asks (bounded in practice; no spec
  limit found).
- Confidence: **moderate-high** that C is the right direction; **moderate** on the exact
  re-run-safety signal (annotations vs an explicit flag).

### 6.3 What statelessness implies elsewhere

| Area                       | Implication                                                                                                                                                                                                                                                                                                                                            | Confidence                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| **Sessions**               | Unchanged as an agentick concept. They are durable server-side state, which the spec explicitly allows for persistent work. They lose any tie to an MCP connection.                                                                                                                                                                                    | high                                                                 |
| **MCP client connections** | For 2026 servers the per-session `McpClientHarness` loses its main justification (the in-call ask now returns in the call's result). Connections can be pooled per (server, credential). For 2025 servers, server→client requests are still connection-scoped, so per-session construction stays justified.                                            | moderate-high                                                        |
| **MCP server harness**     | Connection-scoped state (`openConnections`, per-connection task registry, per-connection roots and log level) must go per-request or into shared stores. `ctx.mcp.connectionId` has no 2026 meaning.                                                                                                                                                   | high                                                                 |
| **Inbox**                  | Unaffected for agentick traffic. MRTR traffic never touches it (the answer arrives inside the retried request). Task answers (`tasks/update`) reach the owning node by address, as cancels already do.                                                                                                                                                 | moderate-high                                                        |
| **Cluster routing**        | Ephemeral MCP calls: any node, no affinity. Tasks: the reading node must see a durable record (`tasks/get` from anywhere) and an answer must reach the node holding the live work — task id → owner address, as `ClusterInbox` already does for addresses. `Mcp-Name: <taskId>` also lets a load balancer route by task.                               | moderate (no cross-node ask test exists, `waiting-requests.md` §2.2) |
| **Waiting-request layer**  | Delete the durable half (store, codec, `resume`, `mintRequestState`, `resumeWithState`, `onSettle`). Keep the live registry and the per-ask snapshots. The token codec belongs at the MCP edge and the SDK ships it; the durable record belongs to the task.                                                                                           | high                                                                 |
| **Restart**                | Unwound asks survive any restart for free (the client holds the state). Parked asks inside tasks survive only as far as ADR 68/109 allow (record survives; work re-drives or reads `interrupted`). The existing "rehydrated `input_required` session with no live ask" dishonesty (`waiting-requests.md` §4) is unchanged and still needs its own fix. | high                                                                 |

### 6.4 Tool handler ctx, so one tool works locally, over agentick's wire and over MCP

Today the ctx has `elicit`, `signal`, `progress`, `tasks`, `task`, `transport: "in-process" | "mcp"`
and an `mcp` facet built around a connection (`spec/src/data/tool-handler.ts:90-329`). Under
Direction C:

- `ctx.elicit.*(key, …)` — keyed; answer memo first; park / unwind / promote chosen by the
  crossing. A handler never branches on transport.
- `ctx.signal`, `ctx.progress` — unchanged; they already map onto both eras.
- `ctx.tasks` — unchanged; promotion at the MCP edge uses it.
- `ctx.mcp` — per-request facts only: `protocolVersion`, `clientInfo`, `clientCapabilities`, the
  authenticated user, `progressToken`; `connectionId` and `clientRoots` become 2025-only and should
  be optional (they are already deprecated upstream).
- `ctx.transport` — keep as an observation, never as the way a handler decides how to wait.
- A handler that needs cross-call state uses an explicit handle in its arguments (a session or task
  id) — the spec's own replacement for sessions, and already how agentick tools address tasks.

---

## 7. Open questions for Ryan

1. **Is serving MCP 2026 a v2.0 requirement?** If yes, Direction C's ask keys and the re-run-safety
   signal are v2.0 core work, not MCP-package work. If no, do §4.1 steps 1–3 now and the rest after
   the cut.
2. **2025 clients after migration:** accept the SDK's stateless legacy serving (loses 2025 GET
   stream, resource subscribe, resumability) or keep a sessionful 2025 route? Every deployed MCP
   client today that has not upgraded speaks 2025.
3. **Re-run safety signal:** reuse `readOnlyHint` / `idempotentHint`, or an explicit
   `reentrant: true` on the tool definition? The first adds no surface; the second is more honest
   about intent.
4. **Asking tools for non-Tasks 2026 clients when the tool is not re-run-safe:** fail with a typed
   result (recommended), or unwind anyway with a warning?
5. **Wire break:** one `session/answer` verb with keyed responses in place of
   `respond_to_elicitation` + `respond_to_tool_call` — acceptable now?
6. **Serving agents over MCP:** should a session (or sub-agent) be exposable as an MCP tool that
   always returns a Task? It is the spec-sanctioned shape and makes the gateway an MCP host for
   agents.
7. **`ext-tasks` dependency:** take a pre-1.0 package for Tasks schemas and the client requester, or
   own the (small) wire shapes until it reaches 1.0?

## What I could not verify

- SDK v2 behaviour was read from its published types, README and migration page, not run.
- Whether `WebStandardStreamableHTTPServerTransport` in `server@2.2.0` still supports sessionful
  2025 serving (relevant to open question 2).
- Whether the SDK v2 client enforces issuer-keyed credential storage when the adopter supplies the
  storage provider.
- Whether SDK v2's client-side legacy (2025) server→client request handling tells the handler which
  in-flight call the request belongs to (relevant to pooling 2025 connections).
- `x-mcp-header` emission is listed as the client transport's job in the SDK; not checked in code.
- The exact `@modelcontextprotocol/ext-tasks/core/v2` schemas against the extension spec.

## 8. Sources

Specification (all fetched 2026-10-01):

- Versioning — https://modelcontextprotocol.io/specification/versioning (current: 2026-07-28)
- Changelog 2025-11-25 → 2026-07-28 — https://modelcontextprotocol.io/specification/2026-07-28/changelog
- Streamable HTTP — https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- Multi Round-Trip Requests — https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr
- Subscriptions — https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/subscriptions
- Cancellation — https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation
- Tasks extension (normative) — https://modelcontextprotocol.github.io/ext-tasks/specification/2026-07-28/tasks.html
- SEP-2322 (ephemeral vs persistent tools; historical) — https://modelcontextprotocol.io/seps/2322-MRTR

SDK:

- Migration to 2026-07-28 — https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28
- Repository — https://github.com/modelcontextprotocol/typescript-sdk
- npm registry metadata (`npm view … time`), 2026-10-01, for `@modelcontextprotocol/sdk`,
  `server`, `client`, `core`, `node`, `express`, `hono`, `ext-tasks`
- Tarballs inspected in the session scratchpad (not installed in the repo): `sdk@1.31.0`,
  `server@2.2.0`, `client@2.2.0`, `core@2.2.0`, `node@2.1.0`, `ext-tasks@0.2.2`

Repository:

- `docs/site/specs/waiting-requests.md`, `docs/site/specs/relationships.md`
- `docs/proposals/v2/mcp-era-2026-07-28.md`, `docs/proposals/v2/mcp-parity.md`
- ADRs: `blueprint/23-mcp-as-harness.md` (§ "MRTR loop owned by harness"),
  `40-mcp-server-harness.md`, `43-unified-tool-handler-ctx.md`, `68-persistent-tasks.md`,
  `69-request-escalation.md`, `109-durable-execution.md`, `115-tasks-as-the-background-primitive.md`
- Code cited inline (paths relative to `packages/mcp/src/` unless prefixed).
