# Spec: `agentick/next` — the Next.js route, and the authorization default

Status: proposed, 2026-09-28. Ledger: F-04, F-05, A-08 (noted, not specced), D-08, B-19, N-29 (compiler default only). Research: `client.md` §A3, L6, L7, §C; `wire.md` items 2, 10, 11, B4, B10, B14, "Checked claim".

Out of scope: serving MCP-over-HTTP from the same route (the MCP server projection has its own HTTP mount; this route speaks only the agentick wire).

---

## a. The docs page, as it will read

### Next.js

Serve your agents from a Next.js App Router route handler. One file:

```ts
// app/api/agentick/route.ts
import { route } from "agentick/next";
import { TravelAgent } from "@/agents/travel";

export const runtime = "nodejs";
export const { GET, POST, DELETE } = route({ apps: { travel: <TravelAgent /> } });
```

(The file is `route.tsx` when it contains JSX, or import the element from a `.tsx` module.)

The client points at the route:

```ts
const client = await createClient({ transport: http({ url: "/api/agentick" }) });
```

`route()` builds one gateway per Node process on the first request, starts it, and mounts each app. Editing your agent in `next dev` changes the tree the next turn renders; it does not start a second gateway.

#### Who is calling: `identity`

Without an `identity` option, each browser is its own anonymous principal (an `HttpOnly` cookie holds a random id). Every browser sees only the sessions it created. That is enough for a demo; for real users, pass `identity`. It receives the `Request` and returns who the caller is, `null` for "not signed in" (the route answers 401), or a `Response` to send as-is (a redirect, your own 401).

```ts
import { route } from "agentick/next";
import { auth } from "@/auth"; // NextAuth v5, Clerk, Lucia, your own: route() depends on none of them

export const runtime = "nodejs";
export const { GET, POST, DELETE } = route({
  apps: { travel: <TravelAgent /> },
  identity: async () => {
    const session = await auth();
    if (!session?.user?.id) return null;
    return {
      principal: `user:${session.user.id}`,
      user: { userId: session.user.id, email: session.user.email },
    };
  },
});
```

With Clerk: `const { userId, orgId } = await auth(); return userId ? { principal: userId, user: { userId, orgId } } : null;` (Clerk's `auth()` needs `clerkMiddleware` to match the route.)

`principal` is the ownership key: a session belongs to the principal that created it. `user` reaches your tools as `ctx.user`. Token material never goes in the identity.

#### What a signed-in user may do

By default a principal may **read and act on its own sessions**: create them, send, abort, load history, answer elicitations and tool confirmations, set knobs, cancel tasks, and list its own threads. It may not touch another principal's session, and it may not call control verbs (direct tool dispatch, prompt compilation, gate overrides, state writes, prompt and skill registration) even on its own session. The full list is `OWNER_SCOPES`. To grant more, pass `authorizer`:

```ts
import { ownerAuthorizer, OWNER_SCOPES } from "agentick/next";

route({ apps, identity, authorizer: ownerAuthorizer({ scopes: [...OWNER_SCOPES, "state:set"] }) });
```

Any `Authorizer` works (`staticAuthorizer`, `claimsAuthorizer`, your own). Cross-principal access stays denied under every bundled authorizer.

#### Model and options

Options are flat. Every `createApp` option is accepted at the top level as a default for every app; an app entry can be an element or an object that overrides them:

```ts
route({
  model: openai("gpt-4o-mini"),
  apps: {
    travel: <TravelAgent />,
    support: { root: <SupportAgent />, title: "Support", model: anthropic("claude-sonnet-5") },
  },
});
```

#### Production

```ts
import { Pool } from "pg";
import { defineTimeline } from "agentick";
import { postgresTimelineStore } from "@agentick/timeline-postgres";
import { mySessionStore } from "@/lib/session-store"; // see "Stores" below

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export const runtime = "nodejs";
export const maxDuration = 300; // on Vercel: a POST stays open for the whole turn
export const { GET, POST, DELETE } = route({
  apps: { travel: <TravelAgent /> },
  identity,
  allowedHosts: ["travel.example.com"],
  timeline: defineTimeline({ store: postgresTimelineStore({ executor: pool }) }),
  sessions: { store: mySessionStore },
});
```

Stores default to memory: a restart forgets sessions and history. If you make history durable, make the session registry durable too; the route refuses to start with a durable timeline over an in-memory session store, because the owner record would not survive the restart while the history would (see B-19 below).

`allowedHosts` is required when `NODE_ENV=production`; `route()` fails the first request with an error naming the option instead of returning a bare 403.

> **Deployment constraints**
>
> - **Node runtime only.** `export const runtime = "nodejs"`. On the edge runtime `route()` throws `EdgeRuntimeUnsupportedError`.
> - **One long-lived instance.** The CSRF token is per process, live connections and live sessions are in process memory, and a `POST` is held open for the whole turn. Run `next start` on one instance (or sticky sessions with a single writer per session). Serverless with multiple concurrent instances is not supported.
> - **Function time limits apply to turns.** Set `maxDuration` at least as long as your longest turn.
> - **Next.js 15 or later.** On Next 14 add `export const dynamic = "force-dynamic"`.
> - **Dev server restart invalidates open tabs.** The CSRF token is regenerated; reload the page.

#### Calling the gateway from server code

Put the `route()` call in a module and import it from both the route file and your server actions:

```ts
// lib/agentick.tsx
export const agentick = route({ apps: { travel: <TravelAgent /> }, identity });

// app/api/agentick/route.ts
export const runtime = "nodejs";
export const { GET, POST, DELETE } = agentick;

// app/actions.ts ("use server")
const gateway = await agentick.gateway();
await gateway.as(await identityFromCookies()).app("travel")!.createSession({ sessionId });
```

---

## b. Authorization: probe result and the new default

### b.1 Probe: is `session/send` denied under the default? Yes.

`client.md` L6 says an authenticated developer "gets a working `send`, then a Forbidden error from `loadOlder`". `wire.md` "Checked claim" says `session/send` is denied too. **`wire.md` is correct; L6 is wrong.** Confidence: high (code path read, then run).

Code path:

1. No `authorizer` option → `unconfiguredAuthorizer()` (`packages/gateway/src/harness.ts:732`).
2. Every resolved wire method, porcelain and dynamic, runs `authorizeDispatch` before its handler (`packages/transport/src/server/dispatch.ts:187`). Only `initialize`, `ping` and `_extensions/list` return before it (`:150-167`).
3. `authorizeDispatch` skips policy only for a method declaring `auth: { required: false }` (`dispatch.ts:529`) or for a host with no authorizer (`:532`). No shipped wire extension declares `auth` (grep of `packages/*/src`, excluding tests: zero hits). The gateway always has an authorizer.
4. `unconfiguredAuthorizer` returns `{ allowed: false, reason: "authorizer-unconfigured" }` for any defined principal (`packages/gateway/src/authorizers.ts:85-98`).

Run: `probe.mts` in the session scratchpad (`spec-next/`), executed with `tsx` against workspace sources. It uses a real gateway, `fetchServerTransport` (CSRF off), a `<Timeline/>` app under `reactCompiler()`, a `scriptedAdapter` model, and `Request`→`Response` calls to the handler. The identity callback returns `{ principal: "alice" }`.

| Method (as alice, default authorizer)                              | Result                                          |
| ------------------------------------------------------------------ | ----------------------------------------------- |
| `gateway/list_apps`                                                | -32003 `not authorized for "gateway:list_apps"` |
| `app/create_session`                                               | -32003 `app:create_session`                     |
| `session/send` (new id)                                            | -32003 `session:send`                           |
| `session/send` (session created locally with `principal: "alice"`) | -32003 `session:send`                           |
| `timeline/history` (alice's own session)                           | -32003 `timeline:history`                       |
| `app/list_sessions`                                                | -32003 `app:list_sessions`                      |

Every call returns HTTP 200 with a JSON-RPC error body. Adding an identity without an authorizer locks the user out of the whole API, including their own sessions.

Same run with `permissiveAuthorizer()` (control): alice creates, sends and reads history; bob gets -32003 on `session/send`, `timeline/history`, `session/get` and `app/create_session` for alice's id; `app/list_sessions` returns `[]` for bob and alice's session for alice. The same-principal target rule and the list verbs' own principal scoping (`gateway/src/wire/app-extension.ts:144-160`) already isolate principals.

### b.2 Probe: B-19 (cross-principal access after restart) is real

`probe-b19.mts`, same scratchpad. Process 1: alice sends "alice secret" on `s1` with `fsTimelineStore` and the default in-memory session store, under `permissiveAuthorizer()`. Process 2: a fresh gateway on the same transcript directory.

| Step (process 2, as bob) | Result                                                         |
| ------------------------ | -------------------------------------------------------------- |
| `timeline/history s1`    | -32601 method not found (session not mounted)                  |
| `session/send s1`        | **OK**: remounts `s1`, stamps nothing over the lost owner      |
| `timeline/history s1`    | **OK**: returns seq 0 `user: "alice secret"` and alice's reply |

With the same `InMemorySessionStore` instance shared across both gateways (standing in for a durable session store), process 2 denies bob on all three calls. The owner record in the session store is what the target rule reads (`findRecordPrincipal`, `dispatch.ts:509-511`); a durable timeline without it leaks history across principals. This is why `route()` refuses the partial configuration (§d, `PartialDurabilityError`), and why the production page cannot be completed without a shipped durable `SessionStore` (open question 5).

### b.3 Two more cross-principal gaps found while reading, both prerequisites for a multi-user default

1. **Transport connections are not bound to a principal.** `handleGet` (`packages/transport-http/src/server/fetch-handler.ts:515`) takes no identity; any authenticated caller presenting another caller's `Mcp-Session-Id` attaches to that connection's notification stream. POST with a foreign id dispatches under the POSTer's identity but into the foreign connection's cancel registry (`notifications/cancelled`, `:430-436`); DELETE releases a foreign connection (`:544`). The id is `sess-${Date.now()}-${Math.random()…}` (`:585-587`): not from a CSPRNG. Evidence: code; not probed. Whether the Node `httpServer` path has the same shape: unknown.
2. **`sub/subscribe` never resolves a target.** The dispatch gate keys on `params.sessionId`; subscribe carries its target in `params.scope.id`, so the same-principal rule does not run for any scope kind. The `session-tree` scope is not carved by topology (`packages/gateway/src/wire/subscriptions-extension.ts:29-41`, `TODO(trail-session-resolution-seam)` at `dispatch.ts:499`). Whether bob can receive alice's `session-tree` events today: unknown (not probed). The fix is specced below either way.

### b.4 The new default: `ownerAuthorizer()`

Replaces `unconfiguredAuthorizer` as the gateway default. Deletes `unconfiguredAuthorizer` (no compat).

```ts
export const OWNER_SCOPES: readonly string[];
export interface OwnerAuthorizerOptions {
  /** The scopes an authenticated principal holds on its own sessions. Default: OWNER_SCOPES. */
  readonly scopes?: readonly string[];
}
export function ownerAuthorizer(options?: OwnerAuthorizerOptions): Authorizer; // backend: "owner"
```

Rule, in order:

1. `target` present and `target.principal !== undefined && target.principal !== principal` → deny `target-principal-mismatch` (the existing `sameTarget`, applies to every caller).
2. `principal === undefined` (local pole, no AuthSource) → allow. Unchanged from today.
3. `scope` covered by `options.scopes` (via `scopeCovers`) → allow; otherwise deny `not-an-owner-scope`.

A declared role (`WireMethodAuth.scope`, checked additively at `dispatch.ts:558-563`) is never in `OWNER_SCOPES`, so the owner rule never grants a role. Adopter wire methods are denied until listed.

**Methods the owner rule admits** (`OWNER_SCOPES`, written as scopes; wire method = scope with `:` → `/`):

| Group                    | Scopes                                                                                                                                                                                                                                                                       | Target                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Discovery and lists      | `gateway:list_apps`, `gateway:get_app`, `gateway:list_sessions`, `app:list_sessions`, `app:model_info`                                                                                                                                                                       | none; list verbs scope rows to the caller in the handler                                                       |
| Create                   | `app:create_session`                                                                                                                                                                                                                                                         | none (no id), or an id that does not exist / is the caller's                                                   |
| Converse                 | `session:send`, `session:abort`, `session:close`, `session:respond_to_elicitation`, `session:respond_to_tool_call`, `session:set_client_tools`, `prompts:invoke`, `knobs:set`, `tasks:cancel`, `completions:complete`                                                        | own session                                                                                                    |
| Read own session         | `session:get`, `session:model_info`, `session:list_tools`, `app:get_session`, `timeline:history`, `state:get`, `state:list`, `gates:list`, `resources:list`, `resources:read`, `prompts:list`, `prompts:get`, `prompts:render`, `skills:list`, `skills:get`, `skills:search` | own session                                                                                                    |
| Delete own session       | `app:destroy_session`, `gateway:destroy_session`                                                                                                                                                                                                                             | own session                                                                                                    |
| Discovery on own session | `commands:list`, `timeline:commands`, `knobs:commands`, `skills:commands`, `prompts:commands`, `state:commands`, `elicitation:commands`, `tasks:commands`, `gates:commands`, `resources:commands`                                                                            | own session                                                                                                    |
| Subscriptions            | `sub:subscribe`, `sub:unsubscribe`                                                                                                                                                                                                                                           | own session for `session` / `session-tree` scopes (after the fix below); topology-scoped for `gateway` / `app` |

**Not admitted** (needs a grant): `session:dispatch` (runs any dispatch-exposed tool with caller-chosen input, no model), `session:dry_run`, `session:compile`, `session:project` (return the compiled prompt, system prompt included), `state:set`, `state:delete`, `gates:override`, `gates:clear`, `gates:defer`, `prompts:register|update|remove`, `skills:register|update|remove`, `timeline:compact`, `mcp:*`, every adopter-defined scope, every declared role.

Known limit, kept: a session with no owner (created by host code without a principal) passes rule 1 for any caller who knows its id. Same as every bundled authorizer today. `route()` never creates unowned sessions: it requires a principal on every request (§c). Open question 7.

**Warning at `listen()`.** When at least one bound transport authenticates (`ServerTransport.authenticates === true`, new, §d) and `createGateway` received no `authorizer`, `listen()` emits one warning through the gateway's log facet:

`gateway: transport "http:fetch" authenticates callers and no authorizer was configured; the default ownerAuthorizer admits each principal to its own sessions only (OWNER_SCOPES). Pass \`authorizer\` to grant more or to silence this.`

Whether the `gateway:start` op body has the Observability log facet in-fiber today: unknown; if not, the implementer threads it (do not fall back to `console`).

**Doc and ADR changes.** Amend ADR 51 §4.2/§4.3: deny-by-default now means "deny cross-principal and deny every non-owner verb", with the owner set as the default grant. The §4.3 sequencing constraint still holds: no exposed verb is reachable without passing the gate.

---

## c. Package placement and API types

### c.1 Placement: new package `@agentick/gateway-nextjs`, re-exported as `agentick/next`

`route()` needs `@agentick/gateway` (createGateway, authorizers), `@agentick/transport-http/fetch` (fetchServerTransport), and `@agentick/compiler-react` (the React compiler default, the hot root). It is a framework binding of the hosting layer: `{layer}-{framework}` = `gateway-nextjs`.

| Option                          | Verdict    | Reason                                                                                                                                                                                                                                                                        |
| ------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@agentick/transport-http/next` | reject     | transport-http depends on `spec` + `transport` only. The subpath would add runtime edges to `gateway`, `compiler-react` and `react` from a wire leaf; the gateway already dev-depends on transports' siblings, and a transport depending on its host inverts the graph.       |
| `@agentick/gateway/next`        | reject     | the gateway is compiler-agnostic (`compiler-react` and `react` are devDependencies only). A subpath carrying the React default makes React a runtime dependency of the gateway package and contradicts the design principle (capability in the framework, compiler wraps it). |
| `@agentick/gateway-nextjs`      | **accept** | a leaf: depends on `gateway`, `transport-http`, `compiler-react`, `spec`, `utils`; peer `react`. Nothing but the metapackage depends on it. No dependency on `next` (it speaks web `Request`/`Response`), so tests run without Next.                                          |

Name: `gateway-nextjs`, not `gateway-next`. `-next` reads as the historical v2 package suffix and as the `next` release lane. Precedent for `nextjs` as the framework token: `@sentry/nextjs`, `@clerk/nextjs`. Open question 2.

The capability fixes go to their owning packages, not into the binding: the owner rule and the compiler default live in `@agentick/gateway`, connection binding in `@agentick/transport-http`, subscribe target resolution in `@agentick/transport`.

### c.2 Types

```ts
// @agentick/gateway-nextjs
import type { ReactElement } from "react";
import type { Authorizer, IngressIdentity } from "@agentick/spec";
import type { GatewayHarness, CreateGatewayAppInput } from "@agentick/gateway";

type AppDefaults = Partial<CreateGatewayAppInput["options"]>; // every createApp option, compiler included (defaults to reactCompiler())

export type RouteApp =
  | ReactElement
  | ({
      readonly root: ReactElement;
      readonly title?: string;
      readonly description?: string;
    } & AppDefaults);

export type RouteIdentity = (
  req: Request,
) => IngressIdentity | Response | null | Promise<IngressIdentity | Response | null>;

export interface RouteOptions extends AppDefaults {
  readonly apps: Readonly<Record<string, RouteApp>>; // key = appId
  /** Default: anonymous per-browser principal from an HttpOnly cookie. `null` → 401. An identity without `principal` → 401. */
  readonly identity?: RouteIdentity;
  /** Default: ownerAuthorizer(). */
  readonly authorizer?: Authorizer;
  /** Required when NODE_ENV=production. */
  readonly allowedHosts?: readonly string[];
  readonly allowedOrigins?: readonly string[];
  /** Default true. */
  readonly csrf?: boolean;
  readonly heartbeatIntervalMs?: number;
  /** Singleton key; distinct route() calls in one process need distinct keys. Default "default". */
  readonly key?: string;
}

export interface Route {
  readonly GET: (req: Request) => Promise<Response>;
  readonly POST: (req: Request) => Promise<Response>;
  readonly DELETE: (req: Request) => Promise<Response>;
  readonly OPTIONS: (req: Request) => Promise<Response>;
  /** Boots on first call; the same instance the handlers use. */
  gateway(): Promise<GatewayHarness>;
}

export function route(options: RouteOptions): Route;

export class EdgeRuntimeUnsupportedError extends Error {}
export class PartialDurabilityError extends Error {} // durable timeline/task store, in-memory session store
export class RouteConfigError extends Error {} // e.g. production without allowedHosts
export {
  ownerAuthorizer,
  OWNER_SCOPES,
  staticAuthorizer,
  claimsAuthorizer,
  permissiveAuthorizer,
} from "@agentick/gateway";
```

`trustProxy` is not passed through: the fetch door has no TCP peer, so forwarded-header trust is inert there (`fetch-handler.ts:43-47`, `toWebRequestLike` at `:577` builds no `socket`).

### c.3 Behavior

**Module evaluation (`route(options)` call).** No I/O, no gateway.

1. If `process.env.NEXT_RUNTIME === "edge"` or `typeof EdgeRuntime === "string"` → throw `EdgeRuntimeUnsupportedError("agentick/next requires export const runtime = \"nodejs\"")`. Whether Next's edge bundler fails first on `node:crypto` (imported by `@agentick/transport`, `web-security.ts:42`): unknown; the smoke check records which error the developer sees.
2. Look up `globalThis[Symbol.for("agentick.next")]`, a `Map<string, RouteInstance>`, by `key`.
3. Present (dev re-evaluation): replace the instance's `current` options (identity, authorizer), set each app's root cell to the new element, record app ids added since boot (mounted on next request), warn once for removed ids (left mounted), warn once in dev that `model`, stores, `allowedHosts`, `csrf` apply only after a dev server restart.
4. Absent: create the instance with `boot: undefined`.

**First request.** Each handler reads `req.headers` first (keeps Next 14 static analysis off the handler), then `await instance.boot ??= boot()`:

1. Validate: production without `allowedHosts` → `RouteConfigError`. Any app (after defaults) with `timeline.store` or `tasks.store` whose `backend !== "memory"` and no `sessions.store` → `PartialDurabilityError`.
2. `fetchServerTransport({ identity: resolveIdentity, allowedHosts, allowedOrigins, csrf, heartbeatIntervalMs })`.
3. `createGateway({ transports: [transport], authorizer: delegating, compiler: options.compiler ?? reactCompiler(), model: options.model })`. `delegating.authorize` reads `instance.current.authorizer ?? ownerAuthorizer()` per call, so an edited authorizer applies without a rebuild. Passing it counts as configured: the `listen()` warning does not fire under `route()`.
4. `await gateway.listen()`.
5. For each app: `gateway.createApp(createElement(HotRoot, { cell }), { appId, options: { ...appDefaults, ...entryOverrides } })`.
6. Rejection → clear `instance.boot` (the next request retries), respond 500 with the error message in dev and a generic body in production.

**Per request.** `resolveIdentity(req)`: call `current.identity` (or the cookie default). `Response` → returned verbatim. `null`, or an identity with `principal === undefined` → 401 with the `IngressAuthRequired` body. `route()` never admits the local pole.

**Anonymous default.** Cookie `agentick_principal`, value `crypto.randomUUID()`, principal `anon:<uuid>`; `HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`, plus `Secure` when the request URL is `https:` or `NODE_ENV=production`. Minted when absent and appended to the handler's `Response` headers. Concurrent first requests without a cookie can mint two ids; the client's `initialize` completes before other calls (verify in the e2e test), so this is not expected in practice.

**`HotRoot`.** `function HotRoot({ cell }) { return useSyncExternalStore(cell.subscribe, cell.get); }`. `cell.set(element)` notifies; the reconciler re-renders the root. Whether compiler-react's reconciler schedules a `useSyncExternalStore` update between ticks: unknown; the test `re-evaluation with an edited root …` decides it. Fallback if it does not: re-read the cell at tick start through an existing tick hook.

### c.4 Gateway compiler default (B10, part of N-29)

`createGateway({ compiler })`: a `CompilerProtocol | CompilerFactory` used by `createApp` when the app's options omit `compiler`. `CreateGatewayAppInput["options"]["compiler"]` becomes optional. Neither present → the existing missing-compiler error. The gateway stays compiler-agnostic; `route()` passes `reactCompiler()`. N-29's "one positional `createApp` form" is not part of this spec.

---

## d. Changes by package

| Package / file                                                   | Change                                                                                                                                                                                                                                                                | LOC      |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `spec/src/server/transport.ts`                                   | `readonly authenticates?: boolean` on `ServerTransport`                                                                                                                                                                                                               | +4       |
| `gateway/src/authorizers.ts`                                     | add `ownerAuthorizer`, `OWNER_SCOPES`; delete `unconfiguredAuthorizer`                                                                                                                                                                                                | +60 −20  |
| `gateway/src/harness.ts`                                         | default to `ownerAuthorizer()` (`:732`); `compiler` option + default in `createAppBody`; `listen()` warning                                                                                                                                                           | +30      |
| `gateway/src/dynamic-commands.ts`                                | pass `target: { sessionId, principal }` in the `commands/list` visibility check (`:268`); without it the owner rule sees no target and must list every `*:commands` as untargeted                                                                                     | +6       |
| `gateway/src/index.ts`                                           | export `ownerAuthorizer`, `OWNER_SCOPES`; drop `unconfiguredAuthorizer`                                                                                                                                                                                               | ±3       |
| `gateway/README.md`                                              | authorizer tables (`:316`, `:808`), default description, warning, compiler option                                                                                                                                                                                     | ~30      |
| `transport/src/server/dispatch.ts`                               | resolve the target from `params.scope.id` for `sub/subscribe` when `scope.kind` is `session` or `session-tree` (closes `TODO(trail-session-resolution-seam)` for subscribe). A never-created id resolves no principal and stays admitted (mint, subscribe, then send) | +15      |
| `transport-http/src/server/fetch-handler.ts`                     | `authenticates: identityFn !== undefined`; stamp the creating principal on `FetchSessionConnection`; GET/POST/DELETE with a different principal → 404; `newSessionId` → `crypto.randomUUID()`                                                                         | +30      |
| `transport-http/src/server/transport.ts` / `server.ts`           | `authenticates: authSource !== undefined`; same connection binding if the Node path shares the shape (unknown)                                                                                                                                                        | +5 (+25) |
| `transport-websocket/src/server/*`                               | `authenticates` flag                                                                                                                                                                                                                                                  | +2       |
| `knobs/src/extension.ts:54`                                      | stale comment about `unconfiguredAuthorizer`                                                                                                                                                                                                                          | ±2       |
| **new** `gateway-nextjs/`                                        | `src/route.ts` (~150), `src/identity.ts` anonymous cookie (~40), `src/hot-root.ts` (~25), `src/singleton.ts` (~30), `src/errors.ts` (~20), `src/index.ts`; `package.json`, `tsconfig.json`, `tsconfig.build.json`; `README.md` (~150)                                 | ~270 src |
| workspace                                                        | `pnpm-workspace.yaml` (fixed group AND release-lane map), `website/typedoc.json` entry, `website/.vitepress/config.mts` `PACKAGE_GROUPS`, `pnpm install`                                                                                                              | ~6       |
| `docs/proposals/v2/blueprint/51-invocation-and-authorization.md` | amendment to §4.2/§4.3                                                                                                                                                                                                                                                | ~20      |
| tests (below)                                                    | new and rewritten                                                                                                                                                                                                                                                     | ~550     |

Metapackage (`agentick/next` → `@agentick/gateway-nextjs`) is wired by the metapackage spec.

Source total: about 430 added, 20 removed, excluding tests and docs.

---

## e. Tests

**`@agentick/gateway`** (`src/__tests__/owner-authorizer.spec.ts`, new)

- `ownerAuthorizer admits an authenticated principal to every OWNER_SCOPES scope on its own session`
- `ownerAuthorizer denies session:dispatch, session:compile, state:set and gates:override on the caller's own session`
- `ownerAuthorizer denies every scope on another principal's session with target-principal-mismatch`
- `ownerAuthorizer admits the untargeted owner scopes and denies any other untargeted scope, including a declared role`
- `ownerAuthorizer admits the local pole subject to the target rule`
- `ownerAuthorizer({ scopes }) replaces the admitted set`

**`@agentick/gateway`** (existing files)

- `harness.spec.ts`: `a gateway created without an authorizer installs ownerAuthorizer`; `listen() warns once when an authenticating transport is bound and no authorizer was passed`; `listen() does not warn when an authorizer is passed`; `createApp without a compiler uses the gateway compiler default`; `createApp without a compiler on either side throws the missing-compiler error`
- `dynamic-commands.spec.ts:96-110`: rewrite the `unconfiguredAuthorizer` cases as owner cases; add `commands/list lists the owner's surfaces and a different principal is Forbidden at the gate`
- `identity-scoped-dispatch.spec.ts:129`: becomes `the default authorizer admits an authenticated principal's own create_session`; add `… and denies session:dispatch on it`

**`@agentick/transport`**

- `sub/subscribe with a session-tree scope rooted at another principal's session is Forbidden`
- `sub/subscribe with a session scope on a never-created id is admitted`

**`@agentick/transport-http`** (`embedded-fetch-handler.spec.ts`)

- `a fetch transport with an identity callback reports authenticates`
- `GET with another principal's Mcp-Session-Id is refused 404`; same for POST and DELETE
- `connection ids are UUIDs`

**`@agentick/gateway-nextjs`** (all use a real gateway, a real `<Timeline/>` app under `reactCompiler()`, and `scriptedAdapter` from `@agentick/model/testing`; no Next process)

- `route.e2e.spec.tsx`: a real `@agentick/client` with `http({ url, fetch })`, where `fetch` builds a `Request` and calls the route's `GET`/`POST`/`DELETE` (a per-"browser" cookie jar in the wrapper). Cases:
  - `a client completes a turn through the route's handlers and streams content deltas`
  - `the owner sends and loadOlder returns the turn`
  - `a different principal gets Forbidden on send, loadOlder and session/get for the owner's session`
  - `a different principal's app/list_sessions does not include the owner's session`
  - `initialize completes before the client issues any other request` (the anonymous-cookie assumption)
- `singleton.spec.ts`:
  - `evaluating route() constructs no gateway`
  - `importing the route module twice (vi.resetModules) returns the same gateway`
  - `re-evaluation with an edited root renders the new tree on the next turn of a live session`
  - `re-evaluation swaps identity and authorizer without rebuilding the gateway`
  - `a failed boot clears the singleton and the next request retries`
- `identity.spec.ts`:
  - `identity returning null yields 401 IngressAuthRequired`
  - `an identity without a principal yields 401`
  - `identity returning a Response is delivered verbatim`
  - `with no identity option each cookie jar is its own anonymous principal and cannot read the other's sessions`
  - `the anonymous cookie is HttpOnly, SameSite=Lax, and Secure under https`
- `constraints.spec.ts`:
  - `route() throws EdgeRuntimeUnsupportedError when NEXT_RUNTIME is edge`
  - `a production boot without allowedHosts fails with RouteConfigError naming the option`
  - `a durable timeline store without a session store fails boot with PartialDurabilityError`

**B-19 regression** (owned by the B-19 fix, listed so it is not lost): `a restarted gateway with a durable timeline and in-memory session store does not admit a different principal to the owner's history`. It fails today (§b.2).

---

## f. Real-Next smoke check (for the site track to build; not built here)

`examples/next-chat` in the public repo: Next 15 App Router, `app/api/agentick/route.tsx` exactly as §a, `app/page.tsx` using `@agentick/client-react`, a model chosen by env (`scriptedAdapter` when `OPENAI_API_KEY` is unset, so CI needs no key). A one-line boot log (`agentick: gateway started`) makes gateway count observable.

Checks, scripted with Playwright against the running server:

| Mode         | Check                                                    | Pass                                                                                                                                                |
| ------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `next dev`   | load page, send a message                                | reply renders; tokens arrive over time (at least 2 paint updates before the final one)                                                              |
| `next dev`   | edit the agent's `<System>` text, send again             | reply reflects the edit; exactly one "gateway started" line in the server log                                                                       |
| `next dev`   | two browser contexts                                     | each sees only its own threads                                                                                                                      |
| `next build` | build output                                             | no "gateway started" line (boot is lazy)                                                                                                            |
| `next start` | streaming through Next's compression                     | tokens arrive incrementally (SSE carries `Cache-Control: no-transform`); record whether the `Connection: keep-alive` header is accepted or stripped |
| `next start` | request with a non-loopback `Host` and no `allowedHosts` | first request fails with the `RouteConfigError` message, not a bare 403                                                                             |
| `next start` | cookie                                                   | `Secure` set behind https (run behind a TLS proxy or check the header)                                                                              |
| edge variant | `export const runtime = "edge"`                          | record whether the build fails on `node:crypto` or the route throws `EdgeRuntimeUnsupportedError`; document the one the developer sees              |
| Next 14      | same app on 14.2                                         | works with `dynamic = "force-dynamic"`; record whether it works without it                                                                          |

---

## Lifting the single-instance limit (A-08), not specced

What it would take, for sizing only:

1. CSRF: derive the token by HMAC from a configured secret (or a double-submit cookie); the client re-handshakes on 403 (it cannot today: `transport-http/src/client/transport.ts:145-148`).
2. Connection state: the `Mcp-Session-Id` map (`fetch-handler.ts:155`) and its subscriptions live in one process. Needs either sticky routing or subscriptions served from a cross-instance bus. The cluster inbox does not route to partition owners correctly today (`wire.md` B1).
3. Live sessions: one instance must own a live session, or every request must remount from durable stores (durable `SessionStore` required; B-19).
4. Turns: `session/send` holds the POST for the turn (`session-extension.ts:246`). Detaching the turn from the request needs cursor resume on the notification stream, which the server does not implement (`dispatch.ts:404-440` answers `cursorResume: false`; `wire.md` item 2).
5. Edge: replace `node:crypto` with WebCrypto in `@agentick/transport`.

---

## g. Open questions for Ryan

1. **Default identity when `identity` is omitted.** Options: (a) anonymous per-browser cookie principal; (b) fail closed with 401 like `fetchServerTransport`. **Recommend (a).** It makes the three-line target work, keeps cross-principal denial, and never runs the local pole. The cookie is a bearer credential with the same exposure as any session cookie.
2. **Package name.** `@agentick/gateway-nextjs` vs `@agentick/next` vs `@agentick/gateway-next`. **Recommend `gateway-nextjs`**: follows `{layer}-{framework}`, avoids the `-next` suffix collision. Users see `agentick/next` either way.
3. **`OWNER_SCOPES` contents.** The contested entries: `state:get`/`state:list` (agent state may hold data the app treats as internal), `session:set_client_tools` (lets the browser add tool declarations to its own session), `prompts:invoke`. **Recommend as listed**: the owner already controls the user-role content of its own session, and the client features (A11 browser tools, slash prompts, state slot) fail without them. Exclusions of `session:dispatch` and the compile/project verbs are not contested.
4. **`ServerTransport.authenticates`**, a spec interface change. **Recommend yes**; the gateway has no other way to know an AuthSource exists, and the warning is the F-05/B14 fix.
5. **Durable `SessionStore` before the Next page ships.** No durable `SessionStore` exists (`InMemorySessionStore` only). Without one, the production example cannot be written and `PartialDurabilityError` blocks every durable-history setup behind auth. **Recommend shipping `@agentick/session-store-postgres` first** (DX-LEDGER already recommends it); the Next page's production section is blocked on it.
6. **Transport connection binding (§b.3.1) in this change.** **Recommend yes**: with the owner default, multi-user Next apps become the documented path, and the unbound GET stream is a cross-principal read on that path.
7. **Unowned sessions under the target rule.** A session with no principal is reachable by any authenticated principal who knows its id, under every bundled authorizer. **Recommend leaving the rule as is** in this change (route never creates unowned sessions; host code that does is trusted) and adding a `TODO(unowned-session-target)` at `sameTarget`. Changing it needs the gate to distinguish "no such session" from "session with no owner", which `AuthorizeInput` cannot express today.
8. **`allowedHosts` required in production** vs defaulting to the request's own `Host`. **Recommend required**: defaulting to the request's `Host` disables the DNS-rebinding check. The error message names the option, which covers B8's first-deploy failure for this path.
9. **Next version floor.** **Recommend Next 15**, with Next 14 documented as "add `dynamic = 'force-dynamic'`" after the smoke check confirms it.
10. **Graceful shutdown.** `route()` registers no signal handlers; `gateway.close({ drain })` ignores `drain` (B3). **Recommend no handlers** until B3 is fixed; state it in the constraints box.
