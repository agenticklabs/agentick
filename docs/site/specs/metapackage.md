# Spec: the `agentick` metapackage and public publishing

Branch `feat/v2` @ `db029c01c`, lane version `1.0.0-next.218`. Resolves DX-LEDGER F-01, F-02 and the Tier 4 release-hygiene bullet. Builds on `research/session.md` §C, corrected where verification disagreed (marked **[corrected]**).

Method: every re-exported name below was checked against the package's source entry with the TypeScript checker (`getExportsOfModule` on the `src` entry file). Names that don't exist yet are listed separately under "added when their spec lands". Public npm state was read from `registry.npmjs.org` on 2026-09-28.

---

## 1. Usage

### 1.1 Hello world: one install, two imports

```bash
npm i agentick@next @agentick/model-openai@next react
```

```tsx
import { createApp, System } from "agentick";
import { openai } from "@agentick/model-openai";

const app = await createApp(<System>You are a helpful assistant.</System>, {
  model: openai("gpt-4o-mini"),
});
console.log((await app.send("Hi")).response);
```

`@next` is required on every install line until the v2.0 cut: `npm i agentick` resolves `latest`, which is v1 `0.15.4` (§5.1). Providers stay separate installs because each one pulls in a heavy SDK. Vercel's `ai` does the same with `@ai-sdk/*`.

### 1.2 A realistic agent

```tsx
import {
  createApp,
  createTool,
  defineTimeline,
  System,
  Section,
  Timeline,
  Knobs,
  useKnob,
} from "agentick";
import { MemoryTimelineStore, hydrateTail } from "agentick/stores";
import { anthropic } from "@agentick/model-anthropic";
import { z } from "zod";

const Lookup = createTool({
  name: "lookup_order",
  description: "Fetch an order by id",
  inputSchema: z.object({ id: z.string() }),
  handler: async ({ id }, { ctx }) => {
    const ok = await ctx.elicit?.confirm(`Look up order ${id}?`);
    return [{ type: "text", text: JSON.stringify({ id, ok }) }];
  },
});

function Support() {
  const [tone] = useKnob("tone", "brief", { description: "Answer style" });
  return (
    <>
      <System>You are a support agent. Answer {tone}.</System>
      <Timeline />
      <Section id="policy">Refunds within 30 days.</Section>
      <Lookup />
      <Knobs />
    </>
  );
}

const app = await createApp(<Support />, {
  model: anthropic("claude-sonnet-5"),
  timeline: defineTimeline({ store: new MemoryTimelineStore(), hydrate: hydrateTail(200) }),
});
```

This uses three import roots: the metapackage, the provider, and zod. Today's equivalent needs eight (`@agentick/app/react`, `compiler-react`, `timeline`, `timeline/react`, `knobs/react`, the provider, and zod). The `<Lookup />` element form is D-01 (Preview); the rest compiles today once the re-exports exist. The `MemoryTimelineStore` constructor arguments are unverified. Take them from its signature when the example is typechecked.

### 1.3 A served agent

```tsx
import { createGateway, webSocketServerTransport } from "agentick/server";
import { reactCompiler } from "agentick";
import { openai } from "@agentick/model-openai";
import { Support } from "./support";

const gateway = await createGateway({ transports: [webSocketServerTransport({ port: 8080 })] });
await gateway.listen();
await gateway.createApp(<Support />, {
  appId: "support",
  compiler: reactCompiler(),
  model: openai("gpt-4o-mini"),
});
```

Superseded by N-29: `createGateway` from `agentick/react` defaults every app to the React compiler, so the `compiler:` line and the `reactCompiler` import drop.

### 1.4 A browser client

Today (Shipped surface, re-exported):

```tsx
import { createClient, websocket } from "agentick/client";
import { useHandle } from "agentick/client/react";

const client = await createClient({ transport: websocket({ url: "wss://example.com/agentick" }) });
await client.connect();
const session = client.session("sess-123");

export function Transcript() {
  const entries = useHandle(session.timeline);
  return (
    <ul>
      {entries.map((e) => (
        <li key={e.id}>{JSON.stringify(e.content)}</li>
      ))}
    </ul>
  );
}
```

Planned (F-03): `import { useChat } from "agentick/client/react"`.

### 1.5 Next.js (reserved)

```ts
// app/api/agentick/[...path]/route.ts
export { GET, POST } from "agentick/next"; // shape owned by the Next.js route spec (F-04)
```

---

## 2. The package

### 2.1 Location and principle

- The package lives in `packages/agentick/`. First delete the untracked v1 residue there: `.turbo/`, `node_modules/` and `tsconfig.build.tsbuildinfo`. All three are gitignored and there is no `package.json`. See session.md §0.1.
- The package is pure re-exports plus dependency pinning. It has no code, no wiring and no defaults (ADR 27). Every name is an explicit named re-export. There is no `export *`, for two reasons:
  - Two `export *` sources exporting the same name is a TS2308 error. Example: `createTool` exists in both `@agentick/tool` and `@agentick/compiler-react`.
  - Every name in the metapackage is a docs promise, so the surface is curated on purpose.
- Barrels are single-environment:
  - `agentick`, `agentick/server`, `agentick/stores` and `agentick/next` are server-only.
  - `agentick/client`, `agentick/client/react` and `agentick/client/angular` are browser-safe. Verified: no `ws` or `node:` imports under `transport-{http,websocket}/src/client|shared` or `client{,-core}/src`.
  - `agentick/testing` is test-runner only.

### 2.2 `package.json`

```jsonc
{
  "name": "agentick",
  "version": "1.0.0-next.218",
  "description": "Applications for models, built with React. The agentick framework in one install.",
  "type": "module",
  "license": "MIT",
  "repository": { "type": "git", "url": "git+https://github.com/agenticklabs/<public-repo>.git" }, // §3.3
  "homepage": "https://agentick.dev", // unknown: confirm domain
  "sideEffects": false,
  "files": ["dist"],
  "exports": {
    ".": { "types": "./src/index.ts", "import": "./src/index.ts", "default": "./src/index.ts" },
    "./server": {
      "types": "./src/server.ts",
      "import": "./src/server.ts",
      "default": "./src/server.ts",
    },
    "./client": {
      "types": "./src/client.ts",
      "import": "./src/client.ts",
      "default": "./src/client.ts",
    },
    "./client/react": {
      "types": "./src/client-react.ts",
      "import": "./src/client-react.ts",
      "default": "./src/client-react.ts",
    },
    "./client/angular": {
      "types": "./src/client-angular.ts",
      "import": "./src/client-angular.ts",
      "default": "./src/client-angular.ts",
    },
    "./stores": {
      "types": "./src/stores.ts",
      "import": "./src/stores.ts",
      "default": "./src/stores.ts",
    },
    "./testing": {
      "types": "./src/testing.ts",
      "import": "./src/testing.ts",
      "default": "./src/testing.ts",
    },
    // "./next" added with the Next.js route spec (§2.3.7)
  },
  "publishConfig": {
    "access": "public",
    "exports": {
      /* same keys → ./dist/<file>.{js,d.ts} */
    },
    "main": "./dist/index.js",
    "types": "./dist/index.d.ts",
    // typesVersions: generated by `node scripts/sync-types-versions.mjs` (keys "server", "client", "client/react", "client/angular", "stores", "testing")
  },
  "dependencies": {
    "@agentick/app": "workspace:*",
    "@agentick/compiler-react": "workspace:*",
    "@agentick/session": "workspace:*",
    "@agentick/spec": "workspace:*",
    "@agentick/tool": "workspace:*",
    "@agentick/model": "workspace:*",
    "@agentick/timeline": "workspace:*",
    "@agentick/knobs": "workspace:*",
    "@agentick/state": "workspace:*",
    "@agentick/gates": "workspace:*",
    "@agentick/tasks": "workspace:*",
    "@agentick/resources": "workspace:*",
    "@agentick/store": "workspace:*",
    "@agentick/gateway": "workspace:*",
    "@agentick/transport-http": "workspace:*",
    "@agentick/transport-websocket": "workspace:*",
    "@agentick/transport-in-process": "workspace:*",
    "@agentick/client": "workspace:*",
    "@agentick/client-react": "workspace:*",
    "@agentick/client-angular": "workspace:*",
  },
  "peerDependencies": { "@angular/core": "^20.0.0", "react": "^19.0.0", "vitest": "^4.0.0" },
  "peerDependenciesMeta": {
    "@angular/core": { "optional": true },
    "react": { "optional": true },
    "vitest": { "optional": true },
  },
  "devDependencies": {
    "@angular/core": "^20.3.24",
    "rxjs": "^7.8.2",
    "@types/react": "^19.2.5",
    "react": "^19.2.4",
    "vitest": "^4.0.18",
    "zod": "^4.1.13",
  },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "lint": "oxlint src/",
    "format:check": "oxfmt --check src/",
    "clean": "rm -rf dist tsconfig.build.tsbuildinfo",
  },
  "engines": { "node": ">=20.19" },
}
```

Notes:

- `workspace:*` becomes the exact version at pack time. That makes the metapackage a lockstep pin of the whole bundled set. That's intended, and it's the source of the version-skew risk in §5.3.
- `sideEffects: false` is safe here. Runtime slot registration (`registerNamespaceSlot` in each `augment.ts`) doesn't depend on the metapackage's barrels. `@agentick/session/src/session-bridges.ts` value-imports `KnobsHarness`, `StateHarness`, `GatesHarness` and `TimelineHarness`, and `@agentick/app` value-imports tasks, elicitation, resources, credentials and completions. Each augmenting package keeps its own `augment.js` alive: timeline, knobs, state and completions list it in `sideEffects`, and the rest omit the field, so they default to side-effectful.
- `react` is a peer only. The metapackage must not add `react` to `dependencies` (§5.1).
- `@angular/core` is an optional peer for `agentick/client/angular` only, the same shape as `react`. `@agentick/client-angular` uses `inject()` and signals with no decorators, so it ships as plain `tsc` output (no ng-packagr, no partial compilation). The root entry is proven Angular-free by `no-react.spec.ts`.
- The `vitest` optional peer exists only for `agentick/testing` (§2.3.6).
- Every `@agentick/*` dependency's own `dependencies` must be publishable (non-private). The existing `scripts/dep-graph-gate.mjs` checks the metapackage like any other package: each re-exported specifier's package must be a declared dependency.

### 2.3 Entry files (verified names)

#### 2.3.1 `src/index.ts` → `agentick` (server, React authoring)

```ts
export {
  createApp,
  run,
  AppHarness,
  type CreateAppOptions,
  type RunOptions,
  type RunHandle,
} from "@agentick/app/react";

export {
  // messages and content
  System,
  User,
  Assistant,
  Message,
  Event,
  Grounding,
  Section,
  Paragraph,
  H1,
  H2,
  H3,
  Text,
  Code,
  Image,
  Audio,
  Video,
  ToolResult,
  Output,
  ProviderTool,
  Project,
  ToolGate,
  Markdown,
  XML,
  PlainText,
  FormatScope,
  Formatted,
  // tools and compiler
  createTool,
  reactCompiler,
  // hooks
  useData,
  useSession,
  useLoopControl,
  useContextInfo,
  useActiveModel,
  useModelRegistration,
  useResponseFormat,
  useGuardToolDispatch,
  useTransformToolDispatch,
  useTransformModelInput,
  useOnMount,
  useOnUnmount,
  useOnTickStart,
  useOnTickEnd,
  useOnExecutionStart,
  useOnExecutionEnd,
  useOnToolStart,
  useOnToolEnd,
  useOnModelGenerateStart,
  useOnModelGenerateEnd,
  useOnError,
  OnToolEnd,
  GuardToolDispatch,
  // …one component per observer / interceptor hook
  type MessageProps,
  type SectionProps,
  type GroundingProps,
  type OutputProps,
} from "@agentick/compiler-react";

export {
  Timeline,
  Transcript,
  Compaction,
  useTimeline,
  compactEntries,
  type TimelineProps,
} from "@agentick/timeline/react";
export { defineTimeline } from "@agentick/timeline";
export { Knobs, useKnob, type UseKnobOptions } from "@agentick/knobs/react";
export { useSessionState } from "@agentick/state/react";
export { gate, useGate, stopOnTools } from "@agentick/gates/react";

export { createToolGroup } from "@agentick/tool";
export { delegationTools, type Delegation } from "@agentick/session";
export { generate, generateObject, withRetry, withFallback } from "@agentick/model";

export type {
  SendInput,
  SendResult,
  StreamEvent,
  ContentBlock,
  TimelineEntry,
  ToolDeclaration,
  ToolHandlerCtx,
} from "@agentick/spec";
```

Changes from session.md §C:

- **[corrected]** Added `reactCompiler`, needed by the served agent in §1.3.
- **[corrected]** Added `defineTimeline`, the D-16 core factory. The slot takes `TimelineConfig = TimelineDefinition | TimelineHarnessProtocol`.
- **[corrected]** `createTool` comes from compiler-react, not `@agentick/tool`, because compiler-react's version returns the element-capable tool. `@agentick/tool` contributes only `createToolGroup`.
- **[corrected]** `SystemEvent`, `UserAction` and `StateChange` exist in `compiler-react/src/react/components/index.ts:30` but aren't re-exported from `compiler-react/src/index.ts`. Fix that in compiler-react (one line, a cross-package change for Ryan to confirm), then add them here.
- `List`, `ListItem`, `Table`, `Row`, `Column`, `Json`, `Document` and `Header` don't exist anywhere, so CLAUDE.md is stale (ledger Tier 4). They're omitted.

Considered and excluded: `useBridges`, `useModelBridge`, `useToolBridge`, `useRenderContext`, `useCommandInterceptor*`, `BridgeProvider` and the devtools functions. These are framework-author surface; import them from `@agentick/compiler-react` directly.

#### 2.3.2 `src/server.ts` → `agentick/server` (Node)

```ts
export { createGateway } from "@agentick/gateway";
export { webSocketServerTransport, websocketServer } from "@agentick/transport-websocket/server";
export { httpServerTransport, httpServer } from "@agentick/transport-http/server";
export { fetchServerTransport } from "@agentick/transport-http/fetch";
export { inProcessServerTransport } from "@agentick/transport-in-process";
```

This subpath is kept out of the root because the WebSocket transport pulls in `ws`, and an in-process agent doesn't need it.

#### 2.3.3 `src/client.ts` → `agentick/client` (browser)

```ts
export { createClient, type Client, type CreateClientOptions } from "@agentick/client";
export { websocket } from "@agentick/transport-websocket/client";
export { http } from "@agentick/transport-http/client";
```

**[corrected]** session.md §C left out the client transports, so a browser client couldn't be built from the metapackage alone.

#### 2.3.4 `src/client-react.ts` → `agentick/client/react` (browser + React)

```ts
export { useHandle, useView, type ViewCapableHandle } from "@agentick/client-react";
```

#### 2.3.4a `src/client-angular.ts` → `agentick/client/angular` (browser + Angular)

```ts
export {
  AGENTICK_CLIENT,
  fromHandle,
  injectChat,
  injectConnection,
  injectValue,
  provideAgentick,
  type Bound,
  type ChatRef,
  type Connection,
  type ProvideAgentickOptions,
  type ValueSource,
} from "@agentick/client-angular";
```

#### 2.3.5 `src/stores.ts` → `agentick/stores` (Node)

```ts
export {
  MemoryTimelineStore,
  defineTimelineStore,
  hydrateTail,
  hydrateFromStore,
  hydrateProjected,
  type TimelineStore,
} from "@agentick/timeline";
export { InMemorySessionStore, type SessionStore } from "@agentick/session";
export { InMemoryTaskStore, type TaskStore } from "@agentick/tasks";
export { createKnobStore, type KnobStore } from "@agentick/knobs";
export { createStateStore, type StateStore } from "@agentick/state";
export { InMemoryResourceStore } from "@agentick/resources";
export { MemoryCollection, MemoryLog } from "@agentick/store";
```

This follows D-19: one import root for every in-memory default and every store protocol type. Durable adapters stay as separate installs because they carry driver dependencies: `@agentick/timeline-postgres`, `timeline-fs` and `tasks-store-postgres`.

#### 2.3.6 `src/testing.ts` → `agentick/testing` (test runner)

```ts
export { scriptedAdapter, type ScriptedAdapter } from "@agentick/model/testing";
export { flush, waitFor } from "@agentick/compiler-react/testing";
export { runStoreConformance } from "@agentick/store/testing";
export { runTimelineStoreConformance } from "@agentick/timeline/testing";
export { runSessionStoreConformance } from "@agentick/session/testing";
```

**Defect found:**

- `@agentick/model/testing` re-exports `media-declaration.ts`, which has a top-level `import ... from "vitest"`.
- ESM evaluates the whole module graph, so `import { scriptedAdapter } from "agentick/testing"` fails with `ERR_MODULE_NOT_FOUND` under `node:test` or Jest when vitest isn't installed.
- `session/src/testing/kill-resume-acceptance.ts` has the same pattern.

**Recommendation:** move `runMediaDeclarationCheck` behind a separate subpath (`@agentick/model/conformance`) so the double is runner-agnostic. Until that lands, `vitest` is a documented requirement of `agentick/testing`. The conformance runners are included because D-19 promises "implement it for your database" as a testable claim.

#### 2.3.7 `agentick/next` (reserved)

- **Re-export source:** the public entry of the package the Next.js route spec (F-04) creates. That spec owns the name. Today's underlying mechanism is `fetchServerTransport` from `@agentick/transport-http/fetch`, which is a web-standard `(Request) => Response` handler.
- **Constraint for that spec:** the handler must not import `next` at module scope. If it did, the metapackage would have to take `next` as a peer for every adopter. Web-standard `Request`/`Response` is enough for App Router route handlers.
- **This spec's action:** add the export key and entry file when that package exists. Don't reserve an empty entry now, because an empty entry is a published promise that resolves to nothing.

#### 2.3.8 Adopter surface forwarded from internal packages (landed 2026-09-29)

Adopters import from `agentick*` only; nothing public requires `@agentick/spec`, `@agentick/runtime` or another internal package. Evidence: `spec-exports-audit.md` (Knowify, `agentick-public`, package READMEs).

| Entry             | Values                                                                                                                                                                                                                                                                                                                                                          | Types                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentick`        | `blocks` (namespace), `jsonSchema`, `toJsonSchema`, `registerJsonSchemaConverter`, `extractText`, the 27 `is*Block` guards, `logEventQuery`, `progressEventQuery`, `timelineEventQuery`, `channelEventQuery`, `sessionStatusEventQuery`, `isAgentickError`, `ElicitationCancelled`, `ElicitationDeclined`, `SessionNotFoundError`, `tag` (`@agentick/compiler`) | `App`, `Session`, `Gateway`; `SessionMessage`, `MessageSource`, `ToolHandler`, `ToolGroupInfo`, `ToolConfirmationResolution`, the block interfaces, `Elicit`, `ElicitOutcome`, `AppExtension`/`AppInstaller`, `SessionExtension`/`SessionInstaller`, `TaskInfo`, `TaskStatus`, `Cost`, `CostRollup`, `UsageStats`, `AgentickError`, `ProtocolEvent`, `LanguageModelAdapter`; `CommandHooks`, `CommandGuards`, `InterceptorCtx` (from `@agentick/runtime`); `Observability`, `OperationCtx`; `PromptDeclaration`, `PromptRenderCtx`, `Skill` |
| `agentick/server` | `IngressAuthRequired`, `IngressAuthFailed`, `IngressCredentialUnsupported`, `AuthorizerRequiredError` (gateway)                                                                                                                                                                                                                                                 | `GatewayExtension`, `ServerTransport`, `IngressIdentity`, `IngressCredential`, `AuthSource`, `Authorizer`                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `agentick/client` | `extractText` (via `@agentick/client`), `blocks`, `jsonSchema`, `foldCost`, `isAgentickError`, `SessionNotFoundError`, the `is*Block` guards                                                                                                                                                                                                                    | `ContentBlock`, `TimelineEntry`, `MessageTimelineEntry`, `StreamEvent`, `SendResult`, `SessionHandle`, `ClientTransport`, `EventFrame` (via `@agentick/client`); `ClientMiddleware`, `SessionSendParams`, `SessionMessage`, `TurnBoundaryEntry`, `ToolPresentation`, `StopCause`, `TaskInfo`, `TaskStatus`, `Cost`, `CostRollup`, `UsageStats`, `AgentickError`                                                                                                                                                                             |
| `agentick/wire`   | `defineWireExtension`, `WireRpcError`, `ErrorCode`                                                                                                                                                                                                                                                                                                              | `WireMethods`, `WireMethod`, `WireParams`, `WireResult`, `WireNotifications`, `ErrorData`, `WireErrorCode`, `WireErrorData`, `WireExtension`, `WireExtensionContext`                                                                                                                                                                                                                                                                                                                                                                        |
| `agentick/stores` | `ReadFailed`, `WriteFailed`, `CursorEvictedError`                                                                                                                                                                                                                                                                                                               | `StoreCtx`, `Store`, `CollectionStore`, `CollectionMutation`, `LogStore`, `LogMutation`, `LogQuery`, `LogFrom`, `LogHistoryOptions`, `SeqTagged`, `ResourceStore`, `SessionRecord`, `SessionStoreQuery`, `SessionFrom`, `SessionIndex`, `SessionIndexQuery`, `GatewaySessionRecord`, `TaskRecord`, `TaskStoreQuery`, `PromptStore`, `PromptStoreQuery`, `PromptDeclarationRecord`, `SkillStore`, `SkillStoreQuery`, `EventQuery`, `Cursor`, `CursorPage`, `PageRequest`                                                                     |

- **Handles.** `App<P, R> = AppHarness<P, R>`, `Session<P> = SessionHarnessProtocol<P>`, `Gateway<R> = GatewayHarness<R>` are metapackage aliases; internal packages keep their names until the #243 rename. The root no longer exports `AppHarness`.
- **Augmentation (landed 2026-09-29, `specs/wire.md`).** The adopter-widened interfaces live in the global `Agentick` namespace (`WireMethods`, `WireNotifications`, `ErrorData`, `MessageSource`); entries export type aliases. One `declare global { namespace Agentick { … } }` block is the only path, for built-ins and adopters alike. `declare module "agentick/wire"` / `"@agentick/spec"` is `TS2300`. `agentick/wire` is environment-neutral and the only import path for the wire names (`augmentation.spec.ts`, `wire-augmentation-order.spec.ts`).
- **Never re-exported under the spec name** (collisions): `RunOptions`, `GuardDecision`, `Resources`, `FormatScope`. Blocks stay a namespace; flat `text`/`image`/`document` would shadow DOM globals and sit beside the `system()`/`user()` builders.
- **Typed event payloads.** `logEventQuery` / `progressEventQuery` / `timelineEventQuery` return `EventQuery<Payload>`, and `app.events` / `gateway.events` yield `ProtocolEvent<T>`, whose `payload` is `T`; the `payload as { level; data }` cast in public examples is gone.
- **Prompts and skills are installed separately** (`@agentick/prompts`, `@agentick/skills`), so the root forwards only their data types; `withPrompts`, `definePrompt` and `withSkills` stay in their packages.
- **Not forwarded, by design:** harness protocols, `HookBridges`/`NamespaceSlots`, model-execution types (`ExecuteInput`, `LanguageModelInput`, `ExecutionTarget`), JSON-RPC types, the substrate (`OperationJournal`, `MessageInbox`, …), `SPEC_VERSION`, `decisions`.

### 2.4 Added when their spec lands

| Name                                        | Entry                   | Source spec                                |
| ------------------------------------------- | ----------------------- | ------------------------------------------ |
| `Model`                                     | `agentick`              | D-02 (`<Model>` sugar, ADR 56 slice 1)     |
| `SystemEvent`, `UserAction`, `StateChange`  | `agentick`              | one-line compiler-react index fix (§2.3.1) |
| `useChat`                                   | `agentick/client/react` | F-03                                       |
| route handler (`GET`, `POST`, or a factory) | `agentick/next`         | F-04                                       |
| string + thenable `session.send("Hi")`      | none (behavior)         | session.md B9                              |

### 2.5 Type test: augmentations load through the metapackage

The file is `packages/agentick/src/__tests__/surface.spec.tsx`. It runs under `pnpm typecheck`, since tests are included in the strict typecheck, and under vitest via `expectTypeOf`.

```tsx
import { describe, expectTypeOf, it } from "vitest";
import { createApp, createTool, defineTimeline, System, type Delegation } from "agentick";
import type { App, Elicit } from "agentick";
import { scriptedAdapter } from "agentick/testing";

describe("agentick surface", () => {
  it("accepts the bundled namespace slots on createApp", () => {
    const build = () =>
      createApp(<System>x</System>, {
        model: scriptedAdapter("ok"),
        timeline: defineTimeline(),
        knobs: {},
        state: {},
      });
    expectTypeOf(build).returns.resolves.toEqualTypeOf<App<unknown>>();
  });

  it("rejects an unknown slot", () => {
    // @ts-expect-error — negative control: proves the positive case isn't vacuous
    createApp(<System>x</System>, { model: scriptedAdapter("ok"), notASlot: {} });
  });

  it("exposes ctx.delegation and ctx.elicit to tool handlers", () => {
    createTool({
      name: "t",
      description: "t",
      handler: async (_input, { ctx }) => {
        expectTypeOf(ctx.delegation).toEqualTypeOf<Delegation | undefined>();
        expectTypeOf(ctx.elicit).toEqualTypeOf<Elicit | undefined>();
        return [];
      },
    });
  });

  it("exposes session.knobs on a session", async () => {
    const app = await createApp(<System>x</System>, { model: scriptedAdapter("ok") });
    const session = await app.createSession();
    expectTypeOf(session.knobs.set).toBeFunction();
  });
});
```

- `ctx.elicit` is a hardcoded optional field on `ToolHandlerCtx` (`spec/src/data/tool-handler.ts`), not an augmentation, so its assertion guards the re-export rather than an augmentation. `ctx.delegation` is a real augmentation: `session/src/tools/delegation/augment.ts`, loaded by `import "./augment.js"`, which survives declaration emit (verified in `session/dist/tools/delegation/index.d.ts:12`).
- In the workspace, specifiers resolve to `src` through the dev `exports`, so this test proves the source graph. The published graph (`dist/*.d.ts`) is proved by the consumer smoke in §3.5, which runs this same file against installed tarballs. If that step is left out, a regression in declaration emit ships green.
- Unverified: whether `createSession()` returns a type exposing `.knobs` directly. That comes from the `SessionHarnessProtocol<P>` augmentation in `knobs/src/augment.ts:44`. Adjust the assertion to match the real return type when the test is written.

### 2.6 The `@agentick/app` optional peer

- **Today:** `@agentick/app` declares `@agentick/compiler-react` as an optional peer. `@agentick/app/react` imports it, so `@agentick/app/react` fails to resolve unless the adopter installs compiler-react. pnpm's `autoInstallPeers` skips optional peers.
- **Metapackage:** depends on `@agentick/compiler-react` directly, which fixes this for everyone who installs `agentick`.
- **`@agentick/app` manifest:** no change.
  - Making compiler-react a hard dependency would force React onto adopters who use a non-React compiler with `@agentick/app`. That breaks the "compiler-agnostic app" line.
  - Moving the React `createApp` into compiler-react would create a compiler-react → app edge. That's a generic-to-specific edge the dependency rules reject.
  - An optional peer behind a framework subpath is the established pattern (`ai/react` shipped this way before its split).
- **Fix instead:** app's README install line names compiler-react explicitly, and the resolution error gets a typed message if one is feasible (unknown: ESM resolution errors can't be caught at import time without a dynamic import).

---

## 3. Publishing

### 3.1 What "private source" can mean for a published npm package

Be precise with Ryan on this:

1. **The shipped JS is readable.** It is `tsc` output: unminified ESM that is TypeScript with the types erased. Comments are preserved (`removeComments` isn't set, and `scripts/dep-graph-gate.mjs` relies on that). `.d.ts` files carry every public type and its JSDoc. Anyone can read the implementation at the same fidelity as the source, minus the type annotations inside function bodies.
2. **The license governs reuse, not visibility.** Every package is MIT (five manifests omit the field, see §3.3). MIT permits copying, modifying and redistributing the published code. If "private" is meant to limit reuse, that is a license change (for example BSL or a source-available license). That's a separate decision and would contradict an "install it from npm" open-source posture.
3. **What stays private:**
   - git history
   - tests (`__tests__` is excluded from the build)
   - ADRs, blueprints, proposals, `STATUS.md`
   - `scripts/`, which contains the CodeArtifact account id `785109749066`, the domain and the repo name
   - the issue tracker
   - `spec-conformance` (if it stays private, §4)
   - in-progress branches
4. **Current tarball state (verified, `pnpm pack --dry-run` on `@agentick/app`):**
   - Contents: `LICENSE`, `README.md`, `package.json`, `dist/**`. `pnpm pack` supplies `LICENSE` from the workspace root; no package has its own.
   - `dist` holds 16 `.map` files. The JS maps have `"sources": ["../src/run.ts"]` and no `sourcesContent`, and `src/` isn't shipped. So every map points at a file that doesn't exist.
   - Effect: stack traces map to missing files, and `declarationMap` go-to-definition lands on missing `.ts` files.

**Recommendation** (moderate confidence that it's the right trade):

- Keep `src/` out of tarballs. This is the only sense in which the source stays private.
- Set `inlineSources: true` for the JS maps. Adopters get stack traces and debugger stepping in TypeScript. The extra disclosure over item 1 is only in-body type annotations.
- Set `declarationMap: false` in `tsconfig.build.json`. Declaration maps can't inline sources, so shipped ones will always dangle.
- If Ryan wants the least disclosure instead: ship no maps at all (`sourceMap: false`, `declarationMap: false`). That's a worse adopter debugging experience for close to zero secrecy gain.

The decision is open question Q2.

### 3.2 Dist-tag plan

| Name set                                                                                                    | Today on npm          | During `next`                            | At the v2.0 cut                                               |
| ----------------------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------- | ------------------------------------------------------------- |
| `agentick`                                                                                                  | `latest: 0.15.4` (v1) | `next: 1.0.0-next.N`; `latest` unchanged | `npm dist-tag add agentick@1.0.0 latest`                      |
| The 8 collision names: `@agentick/{client,connector,eval,gateway,mcp,sandbox,sandbox-docker,sandbox-local}` | `latest: 0.15.4` (v1) | `next` only; `latest` stays v1           | `dist-tag add … latest` for each                              |
| The other ~55 `@agentick/*` names, new to npm                                                               | 404                   | first publish with `--tag next`          | `latest` moves to `1.0.0`                                     |
| v1-only names (`@agentick/core`, `@agentick/react`, …)                                                      | `latest: 0.15.x`      | untouched                                | `npm deprecate "<name>@<1" "moved to agentick@1: <url>"` (Q5) |

- **Moderate confidence:** when a package's first publish uses `--tag next` and the package has no `latest`, the npm registry also points `latest` at that version. For new names that's harmless because there's no v1 to shadow. It does make installs inconsistent: `npm i @agentick/app` gets v2, while `npm i @agentick/client` gets v1. This is why every documented install line carries `@next` until the cut.
- **Post-publish check:** `npm view <name> dist-tags` for the `agentick` name and the 8 collision names must show `latest: 0.15.4` unchanged.
- **Version naming:** the v2 line publishes as semver `1.0.0-next.N`, so "v2.0" on npm is `1.0.0`. That's valid, since `1.0.0 > 0.15.4`, but it makes public copy ambiguous. See Q1.

### 3.3 Manifest sweep, before the first public publish

1. **`repository`, `homepage` and `bugs`:** every publishable manifest points at `github.com/agenticklabs/agentick`, which becomes private. From an npm page those links will 404. Repoint them to the public repo, which holds docs, examples and skills (IA "Public repo layout"). Use `repository.directory` only where it resolves in the public repo; otherwise drop it.
2. **Missing `license` and `repository`:** `@agentick/gateway`, `sandbox`, `sandbox-docker`, `sandbox-lambda` and `sandbox-local` have neither. A package with no license field reads as "no license" on npm. Add `"license": "MIT"`.
3. **Private references in `dist`:** grep `dist/**/*.{js,d.ts}` for strings that would dangle or leak:
   - `docs/proposals`, `blueprint/`: JSDoc `@see` links into the private repo
   - `codeartifact`, `785109749066`
   - `knowify`
   - absolute paths
     Rewrite the `@see` links to public docs URLs or drop them. Add this grep as a gate in `verify:publish` (a `scripts/dist-leak-gate.mjs` beside `dep-graph-gate.mjs`).
4. **Declared runtime dependencies:** every published package's runtime `dependencies` must be non-private. The existing dep-graph gate checks import edges but not manifest edges. `spec-conformance` appears only in `devDependencies` today (verified for compiler-react and timeline), so publishing is unaffected.

### 3.4 `scripts/publish.mjs`

Add a third target. The pack-once invariant already guarantees identical bytes and integrity across verdaccio, CodeArtifact and npm, which keeps lockfiles resolved against any of the three valid.

```js
npm: {
  name: "npm",
  registry: "https://registry.npmjs.org/",
  tokenHost: "registry.npmjs.org/",
  authToken: () => {
    const token = process.env.NPM_TOKEN;
    if (!token) throw new Error("NPM_TOKEN unset — granular token with publish on agentick + @agentick/*");
    return token;
  },
  afterPublish: async () => {
    for (const name of ["agentick", ...COLLISION_NAMES.map((n) => `@agentick/${n}`)]) {
      const tags = await (await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}`)).json();
      if (tags["dist-tags"]?.latest?.startsWith("0.15.") !== true)
        throw new Error(`${name}: latest moved off v1 — run npm dist-tag add ${name}@0.15.4 latest`);
    }
  },
},
```

1. `publishTarball` already passes `--tag next` and `--@agentick:registry=<target>`. That's enough for npm. The unscoped `agentick` goes to the default registry, which is `registry.npmjs.org` in `.npmrc`. For verdaccio and staging, unscoped `agentick` would also go to npmjs because only the scope is redirected. Fix: also pass `--registry=${target.registry}` so the unscoped metapackage goes to the selected target. This is a real bug that only appears once an unscoped package exists in `packages/`.
2. `fetchVersion` builds `${registry}${encodeURIComponent(name)}`, which is correct for scoped and unscoped names on npmjs.
3. **2FA:** if the npm account enforces 2FA on publish, a granular token with "bypass 2FA" is needed. Otherwise the script must accept `NPM_OTP` and pass `--otp` (OTPs expire in about 30 seconds, and a 64-package loop outlives one). Recommendation: granular token scoped to the packages, with bypass.
4. **Provenance:** `npm publish --provenance` requires a supported CI (GitHub Actions or GitLab). Whether npm accepts provenance from a private source repo is unknown; check before planning on it.
5. **Order:** `node scripts/publish.mjs verdaccio staging npm`. Public goes last, so the private targets catch a broken pack first.
6. **Ownership:** `agentick` is maintained by `rlindgren` on npm. Whether `@agentick` is an npm org or a user scope, and who can publish to it, is unknown. Confirm with `npm access list packages @agentick` while logged in.

### 3.5 `verify:publish` additions

1. `node scripts/dist-leak-gate.mjs` (§3.3.3).
2. **`node scripts/consumer-smoke.mjs`**, the adopter's entry point:
   1. After `publish.mjs verdaccio`, create a clean temp directory with a plain `npm init -y`.
   2. Run `npm i agentick@<version> react --registry http://localhost:4873/`. This deliberately uses npm and not pnpm: hoisting is flat, and there are no workspace links.
   3. Copy in `packages/agentick/src/__tests__/surface.spec.tsx` and a `tsconfig.json` with `moduleResolution: "bundler"`, then run `tsc --noEmit`.
   4. Run it again with `moduleResolution: "node10"`. This exercises the `typesVersions` path, including the nested `client/react` key.
   5. Run the §1.1 hello world with `scriptedAdapter` through `tsx`, and assert the response.

   This is the only check that proves the published `.d.ts` graph carries the augmentations.

### 3.6 `.npmrc`

- **This (private) repo:** keep it as is. `@agentick:registry=http://localhost:4873/` routes local installs of published `@agentick/*` names (for example an example app pinned to a registry version) to verdaccio. Workspace packages resolve through links and are unaffected. `publish.mjs` overrides the registry on the CLI for every target.
- **The public repo:** ships no `.npmrc` and no scope redirect. Its examples install from public npm with `@next` specifiers. Its CI runs `npm i agentick@next`. This doubles as the public smoke test.
- **Knowify:** can move from CodeArtifact to public npm once the `next` publishes are routine. That's out of scope here; see Q6.

---

## 4. Release hygiene decisions

| Package                      | Today                                                                    | Decision                                                                       | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@agentick/completions`      | public, `1.0.0-next.218`, not in `fixed` or `lanes`                      | add to both                                                                    | Runtime dependency of `@agentick/app`. It does publish today, because `set-version.mjs` and `publish.mjs` iterate `packages/*` and ignore the groups. That resolves the "unknown" in session.md §0.5: app is installable. The groups still gate pnpm native versioning and changelogs, so the omission is a latent skew.                                                                                                                                                                         |
| `@agentick/model-typesafe`   | public, not grouped                                                      | add to both                                                                    | Documented, installable provider adapter (ADR 112 decisions family). Same lane as every other adapter.                                                                                                                                                                                                                                                                                                                                                                                           |
| `@agentick/model-chatjimmy`  | public, not grouped                                                      | add to both, **or** mark `private: true` (Q4)                                  | It works, but it targets an unofficial public endpoint (chatjimmy.ai) with no SLA. Publishing makes it a supported adapter. Recommendation: publish. It is a zero-dependency second provider useful for demos, and the README already scopes it.                                                                                                                                                                                                                                                 |
| `@agentick/spec-conformance` | `private: true`; listed in `website/typedoc.json:40` and `config.mts:97` | **publish** (remove `private`, add `publishConfig.access`, add to both groups) | D-19 site obligation: `runJournalConformance` is the one store protocol an adopter can't certify against. It also holds the transport, compiler and executor suites that "implement the protocol" docs point at. Dependencies are `spec`, `utils` and `effect`, with a `vitest` peer. Its README line "Internal — not published" is rewritten. If Ryan keeps it private, remove it from typedoc and the website groups instead, and move `runJournalConformance` to `@agentick/runtime/testing`. |
| `agentick` (new)             | none                                                                     | add to both (`"agentick": next`)                                               | New Package Checklist item 2.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Untracked leftovers to delete before creating the package: `packages/agentick` (required: it collides with the new path), `packages/devtools`, `packages/sandbox-secure-exec`, `example/react`, `example/express`, `example/v2`.

---

## 5. Risks

### 5.1 Duplicate React (high likelihood, high severity)

- **Verified:** `@agentick/compiler-react` lists `react: ^19.2.4` in `dependencies` and `react: ^19.0.0` in `peerDependencies`. How npm and pnpm resolve a name listed in both is manager-specific (exact behavior unknown).
- **Failure mode:** an adopter on `react@19.1` gets a second React under compiler-react. `react-reconciler` then drives one copy while the adopter's components import the other, and every hook throws "Invalid hook call".
- **Fix (cross-package, confirm):** delete `react` from compiler-react's `dependencies` and keep it in `devDependencies` for tests. The peer is then the single source.
- **Mismatch:** `client-react` peers `react >=18`, while compiler-react requires 19. The metapackage peers `^19.0.0`, the intersection. Align client-react to `^19.0.0` or document it (Q3).

### 5.2 Augmentations dropped

- **Type level:** augmentations reach the adopter only through `.d.ts` `import "./augment.js"` edges. A future metapackage entry that re-exports only a type-free leaf, or a declaration-emit change, drops them silently. Guarded by §2.5 (source graph) and §3.5 (published graph).
- **Runtime level:** bundler tree-shaking can drop a side-effect-only `augment.js` if a package's `sideEffects` omits it. Today it's safe (§2.2 note). The guard is a check in `dep-graph-gate.mjs`: any package with `src/augment.ts` and a `sideEffects` array must list `./dist/augment.js`. Gates, tasks, elicitation and others have no array; if one adds `sideEffects: false` later, the check fails.

### 5.3 Version skew between `agentick` and direct `@agentick/*` installs (high severity)

- **Verified:** the namespace-slot registry is a module-level `const slots = new Map()` in `runtime/src/substrate/namespace-slots.ts:77`.
- **Mechanism:** `workspace:*` pins exact versions. So `agentick@next.218` plus `@agentick/sandbox@next.221` installs two `@agentick/runtime` copies. Sandbox registers its slot in one copy and the app reads the other. `createApp({ sandbox })` then silently has no sandbox, and `HookBridges` identity checks diverge.
- **Mitigations, recommended together:**
  1. Every docs install line uses the same tag (`@next`), so a single `npm i` resolves one version set.
  2. `@agentick/runtime` detects a second loaded copy at module evaluation (`globalThis[Symbol.for("agentick.runtime")]` holding the first copy's version) and throws a typed `DuplicateRuntimeError` naming both versions and paths. This is a cross-package change to confirm; it fails loudly instead of silently.
  3. Don't switch to `workspace:^`. Caret ranges would dedupe, but they would pair unrelated `next.N` builds, and the no-compat policy makes that unsound.

### 5.4 v1 name collision

- `npm i agentick` without a tag installs v1 `0.15.4` until the cut. Stack Overflow answers, LLM training data and old blog posts will keep pointing at it.
- Mitigations:
  - Every README and docs install line includes `@next`.
  - The public repo README leads with it.
  - `llms.txt` and `AGENTS.md` state the tag explicitly.
  - At the cut, v1-only packages get `npm deprecate` pointing at `agentick@1`.
- The 8 collision names mix lineages in one package history. That's already handled for changelogs (`changelog.storage: repository` in `pnpm-workspace.yaml`).

### 5.5 Root barrel weight

- The `agentick` root imports `@agentick/app`, which pulls in Effect, `@opentelemetry/*` and `@effect/platform`.
- That's acceptable server-side but unknown on edge runtimes: no Vercel Edge or Workers test exists. The `agentick/next` spec must state its runtime (`nodejs` versus `edge`) and test it.

---

## 6. New Package Checklist (CLAUDE.md)

1. **Package setup:** `packages/agentick/` with `package.json` (§2.2), `tsconfig.json` (extends `../../tsconfig.json`, `rootDir: src`, `outDir: dist`, `jsx: react-jsx`, `jsxImportSource: react`, matching app), `tsconfig.build.json` (the standard test exclusions) and `src/{index,server,client,client-react,client-angular,stores,testing}.ts`. Run `node scripts/sync-types-versions.mjs` afterwards.
2. **`pnpm-workspace.yaml`:** add `"agentick"` to the `fixed` array and `"agentick": next` to `lanes`, together with the §4 additions.
3. **`website/typedoc.json`:** skip. The current site is v1 and is being replaced by the public-repo Fumadocs site (IA). A pure re-export package needs no API pages of its own; its names link to the owning package's reference. Separately, remove `spec-conformance` there if Q-§4 keeps it private.
4. **`website/.vitepress/config.mts` `PACKAGE_GROUPS`:** skip, for the same reason. The new site's package index lists `agentick` first.
5. **README:** use the `create-readme` skill. Outline:
   - one-line purpose: "agentick in one install"
   - install with `@next` and the reason
   - hello world (§1.1)
   - the subpath table: entry, environment, and what it re-exports from
   - what's bundled versus installed separately (providers, MCP, sandbox, code, skills, prompts, live, subscriptions, connector, eval, credentials, telemetry-otlp, durable stores, cluster)
   - the rule "pin one version across `agentick` and every `@agentick/*`" (§5.3)
   - Roadmap and known gaps (§2.4)
6. **`pnpm install`**, then `pnpm typecheck`, the root `npx vitest run packages/agentick`, and `pnpm verify:publish`.

---

## 7. Open questions for Ryan

- **Q1. Public version number for "v2".** Keep `1.0.0`, or jump the lane to `2.0.0-next.N`?
  - Recommendation: keep `1.0.0`, and say "agentick 1.0" in public copy, keeping "v2" as the internal line name. npm users see 0.15 → 1.0, which reads as the first stable release.
  - Jumping to `2.0.0-next.219` is legal (monotonic). It costs one `set-version` and aligns with every internal doc.
  - Decide before the first public publish; after that, both stories are on npm.
- **Q2. Source maps.** Recommendation: `inlineSources: true`, `declarationMap: false`, no `src/` in tarballs (§3.1). Alternative: no maps. The license question in §3.1 item 2 is separate and needs an explicit answer if "private" was meant to limit reuse.
- **Q3. Cross-package fixes this spec depends on:**
  1. `SystemEvent`, `UserAction` and `StateChange` into the compiler-react index.
  2. `react` out of compiler-react's `dependencies`.
  3. Split vitest off `@agentick/model/testing` (and `session/testing`'s acceptance runner).
  4. `DuplicateRuntimeError` in runtime.
  5. client-react peer `^19.0.0`.

  Recommendation: approve all five. 1, 2 and 5 are manifest or one-line changes; 3 and 4 are small and remove silent failures.

- **Q4. `model-chatjimmy`: publish or private?** Recommendation: publish (§4).
- **Q5. v1-only packages at the cut:** deprecate with a pointer (recommended), or leave them? Deprecation is reversible (`npm deprecate <name> ""`).
- **Q6. Knowify consumption:** stay on CodeArtifact or move to public npm once `next` publishes are routine? Recommendation: stay on CodeArtifact through the first few public publishes. The pack-once invariant keeps the integrities identical, so switching later needs no lockfile change beyond `resolved` URLs.
- **Q7. `spec-conformance`:** publish (recommended, §4), or keep private and relocate `runJournalConformance`?
