# Knowify's coupling to agentick

Status: measurement, 2026-10-04. Nothing is built or changed. Read-only on both repositories:
Knowify at `nx-knowify` on `fix/assistant/refused-send`, agentick at `feat/crossings`.

Paths starting `apps/` or `libs/` are in `nx-knowify`. Paths starting `packages/` or `docs/` are
in agentick. Confidence is marked **high / moderate / low** on every judgement. Facts are kept apart
from judgements.

---

## 1. The question

agentick's core may be reshaped (`docs/site/specs/foundation-proposal.md`,
`docs/site/specs/north-star.md`). The changes under discussion are:

1. an Effect-native public API with no Promise facades;
2. narrowed `Session` / `App` / `Gateway` types that expose only user-facing verbs;
3. `createApp` no longer accepting the journal, bus, inbox, executors, compiler or
   `interceptorParent`;
4. keyed asks (`{ key, kind, payload }`);
5. resumable executions (an execution can suspend at an ask and be resumed from durable records);
6. one answer verb (`session/answer`) replacing the separate elicitation and tool-call reply verbs;
7. the MCP SDK v2 / MCP 2026 move;
8. session branching (fork, reply, per-message visibility) possibly redesigned.

How much of Knowify would each change take down, where should a seam go, and is Knowify already
reasonably decoupled?

**Short answer.**

- Knowify's agentick usage is **concentrated, not diffuse**. About 1,150 v2 import sites, but the
  implementation-shaped ones sit in roughly 20 server files plus one client service. Effect leaks
  into two Knowify files. **High** confidence.
- The two expensive couplings are both **semantic, not syntactic**:
  - **The chat UI's service layer is written directly against agentick client handles.**
    `conversation.service.ts` is 2,137 lines.
  - **Session branching and execution bookkeeping are in Knowify's Postgres schema, one column per
    agentick field.** No interface hides a change in what a field means.

  **High** confidence.

- A full Knowify-defined "assistant runtime" facade with agentick behind it is **not worth
  building**. Three narrow seams are: a host door, a client conversation port, and a quarantined
  folder for the deep interceptors. Branching needs a product decision, not a seam. **Moderate**
  confidence; the argument is in section 9.

---

## 2. Inventory

### 2.1 Method

- A script parsed every `import`/`export … from` and dynamic `import()` naming `agentick` or
  `@agentick/*` in `apps/` and `libs/` (excluding `node_modules`, `dist`).
- **Count unit.** One row per named symbol per import statement. `import { a, b } from "x"` counts
  as 2 sites.
- **Test files.** Paths matching `.spec.`, `.test.`, `__tests__`, `/testing/`, `/test/` or
  `fixtures`.
- **v1 vs v2.** Knowify runs both lines side by side. A row is v1 when it resolves to a `0.15.x`
  package: `@agentick/core`, `@agentick/shared`, the unscoped `agentick`, the `*-v1` aliases,
  `@agentick/angular`, `google`, `openai`, `bedrock`, `server`, `devtools`, `eval`, `kernel`, and
  `@agentick/gateway` inside `apps/assistant-api` and `libs/mcp`. Versions were checked in each
  project's `node_modules/@agentick/*/package.json`.
  - The unscoped `agentick` is v1 in Knowify: `pnpm-workspace.yaml:35` pins `agentick: ^0.15.4`.
  - Every v2 package is pinned exact at `1.0.0-next.226`, for example
    `apps/assistant-api/package.json:18-40` and `libs/ernesto-v2/package.json:18-42`.
  - `apps/assistant-api` keeps `@agentick/gateway` at `^0.15.4` (`package.json:23`) for the v1 MCP
    gateway, while `libs/ernesto-v2` gets the v2 gateway.
  - `docs/site/KNOWIFY-MIGRATION.md:3` still says Knowify pins `next.218`. It is now `next.226`.

### 2.2 Totals by project

| Project                                      | Line | Prod sites / files | Test sites / files | Notes                                                                                               |
| -------------------------------------------- | ---- | -----------------: | -----------------: | --------------------------------------------------------------------------------------------------- |
| `libs/ernesto-v2`                            | v2   |           307 / 82 |           151 / 34 | the Ernesto app: agent tree, tools, hooks, gateway door                                             |
| `libs/mcp-v2`                                | v2   |           263 / 90 |             16 / 5 | Knowify's MCP server on `@agentick/mcp/server`                                                      |
| `apps/assistant-api` (v2 path)               | v2   |           157 / 44 |            77 / 28 | host: mounts, store adapters, wire extensions, tracking                                             |
| `libs/ernesto-client`                        | v2   |            58 / 13 |            28 / 11 | browser folds over the client handles                                                               |
| `apps/knowify-app` (`k-assistant-v3`, `ai/`) | v2   |            58 / 13 |            30 / 12 | Angular chat panel                                                                                  |
| `libs/ui` chat components                    | none |                  0 |                  0 | zero imports; three comments mention agentick                                                       |
| `libs/ernesto`                               | v1   |           125 / 35 |             29 / 5 | frozen at `0.15.x`                                                                                  |
| `libs/mcp`                                   | v1   |            76 / 71 |                  0 | frozen; replaced by `mcp-v2` at cutover                                                             |
| `apps/assistant-api` (v1 path)               | v1   |            59 / 13 |              2 / 1 | v1 gateway `src/v2/gateway.ts`, `v1-session-store.ts`, `interaction-enricher.ts`, OCR/extract tools |
| `apps/knowify-app` (v1)                      | v1   |              9 / 3 |                  0 | `assistant-session.service.ts` and friends; dead per `KNOWIFY-MIGRATION.md` §5                      |
| `libs/skills`                                | v1   |              4 / 2 |                  0 |                                                                                                     |

v2 totals: **1,146 sites, 357 distinct symbols.** v1 totals: 304 sites.

- v1 cannot be hit by the v2 reshaping. It is pinned to `^0.15` and `^0.15` will not resolve
  `1.0.0-next`.
- v1 is deletion debt, not blast radius. The rest of this document is about v2.

### 2.3 Most-used symbols (v2, all sites)

The Tier column uses the three tiers defined in §3. Where column abbreviations:

- `e2` = `libs/ernesto-v2`
- `mcp2` = `libs/mcp-v2`
- `api` = `apps/assistant-api`
- `ec` = `libs/ernesto-client`
- `app` = `apps/knowify-app`
- `*` = test files

| #   | Symbol                    | From                                                                           | Tier | Sites | Where                                          |
| --- | ------------------------- | ------------------------------------------------------------------------------ | ---- | ----: | ---------------------------------------------- |
| 1   | `createTool`              | `@agentick/tool`, `@agentick/compiler-react`, `@agentick/tool-executor/client` | PUB  |    65 | mcp2 35, e2 25, ec 2, e2\* 2, app\* 1          |
| 2   | `CreatedTool`             | `@agentick/tool`                                                               | PUB  |    49 | mcp2 42, e2 6, mcp2\* 1                        |
| 3   | `jsonSchema`              | `@agentick/spec`                                                               | PUB  |    39 | mcp2 34, ec 2, e2 1, e2\* 1, app\* 1           |
| 4   | `McpRequestContext`       | `@agentick/mcp/server`                                                         | EXT  |    39 | mcp2 37, e2\* 1, mcp2\* 1                      |
| 5   | `StoreCtx`                | `@agentick/spec`                                                               | EXT  |    38 | api 18, api\* 16, e2 2, e2\* 2                 |
| 6   | `* as blocks`             | `@agentick/spec/blocks`                                                        | PUB  |    38 | e2\* 12, e2 10, api\* 8, ec\* 5, mcp2 2, api 1 |
| 7   | `mcpToolExtensions`       | `@agentick/mcp/server`                                                         | EXT  |    35 | mcp2 35                                        |
| 8   | `PromptDeclaration`       | `@agentick/spec`                                                               | PUB  |    33 | mcp2 32, e2 1                                  |
| 9   | `ContentBlock`            | `@agentick/spec`                                                               | PUB  |    30 | e2 12, ec 5, api 4, app 3, e2\* 3, …           |
| 10  | `TimelineEntry`           | `@agentick/spec`                                                               | PUB  |    26 | e2 6, api\* 5, e2\* 5, app\* 4, api 3, …       |
| 11  | `GroupInfo`               | `@agentick/spec`                                                               | PUB  |    15 | mcp2 11, app 2, e2 2                           |
| 12  | `SessionRecord`           | `@agentick/spec`                                                               | EXT  |    12 | api\* 7, api 3, app 2                          |
| 13  | `createClient`            | `@agentick/client-core`                                                        | PUB  |    12 | app\* 5, api\* 2, e2\* 2, ec\* 2, ec 1         |
| 14  | `omitUndefined`           | `@agentick/utils`                                                              | PUB  |    11 | ec 5, app 2, api 2, e2 2                       |
| 15  | `IngressIdentity`         | `@agentick/spec`                                                               | EXT  |    11 | api 4, e2 4, e2\* 3                            |
| 16  | `TimelineStore`           | `@agentick/spec`                                                               | EXT  |     8 | api 3, e2 3, api\* 1, e2\* 1                   |
| 17  | `ProtocolEvent`           | `@agentick/spec`                                                               | IMPL |     8 | api 5, api\* 3                                 |
| 18  | `OperationCtx`            | `@agentick/spec`                                                               | PUB  |     8 | e2 5, mcp2 3                                   |
| 19  | `TaskStatus`              | `@agentick/spec`                                                               | PUB  |     7 | api 5, ec 1, ec\* 1                            |
| 20  | `ConnectorSpec`           | `@agentick/spec`                                                               | EXT  |     7 | e2 5, api 2                                    |
| 21  | `StreamEvent`             | `@agentick/spec`                                                               | PUB  |     7 | ec\* 3, api 1, e2 1, e2\* 1, ec 1              |
| 22  | `CollectionMutation`      | `@agentick/spec`                                                               | EXT  |     7 | api 7                                          |
| 23  | `SeqTagged`               | `@agentick/spec`                                                               | EXT  |     7 | e2 4, api 2, e2\* 1                            |
| 24  | `text`                    | `@agentick/spec/blocks`                                                        | PUB  |     7 | e2 2, api\* 2, e2\* 2, ec\* 1                  |
| 25  | `System`                  | `@agentick/compiler-react`                                                     | PUB  |     7 | e2 4, e2\* 3                                   |
| 26  | `CommandHooks`            | `@agentick/runtime`                                                            | IMPL |     7 | e2 7                                           |
| 27  | `Client`                  | `@agentick/spec`                                                               | PUB  |     6 | app\* 5, ec 1                                  |
| 28  | `MediaSource`             | `@agentick/spec`                                                               | PUB  |     6 | app 3, e2 2, e2\* 1                            |
| 29  | `SessionStore`            | `@agentick/spec`                                                               | EXT  |     6 | api 4, api\* 1, e2 1                           |
| 30  | `Skill`                   | `@agentick/spec`                                                               | PUB  |     6 | api\* 3, api 2, e2 1                           |
| 31  | `reactCompiler`           | `@agentick/compiler-react`                                                     | IMPL |     6 | e2 3, e2\* 2, api\* 1                          |
| 32  | `EventQuery`              | `@agentick/spec`                                                               | IMPL |     6 | api 3, api\* 3                                 |
| 33  | `ToolDeclaration`         | `@agentick/spec`                                                               | PUB  |     6 | e2 4, e2\* 1, mcp2 1                           |
| 34  | `ClientTransport`         | `@agentick/spec`                                                               | EXT  |     5 | app\* 2, ec\* 2, e2\* 1                        |
| 35  | `LanguageModelInput`      | `@agentick/spec`                                                               | PUB  |     5 | app 2, e2\* 2, e2 1                            |
| 36  | `SessionIndex`            | `@agentick/spec`                                                               | EXT  |     5 | api 3, e2 1, e2\* 1                            |
| 37  | `Timeline`                | `@agentick/timeline/react`                                                     | PUB  |     5 | e2 4, api\* 1                                  |
| 38  | `SessionMessage`          | `@agentick/spec`                                                               | PUB  |     5 | e2 2, api 1, e2\* 1, ec\* 1                    |
| 39  | `toJsonSchema`            | `@agentick/spec`                                                               | PUB  |     5 | e2 2, mcp2\* 2, e2\* 1                         |
| 40  | `AppExtension`            | `@agentick/spec`                                                               | EXT  |     5 | e2 5                                           |
| 41  | `Message`                 | `@agentick/compiler-react`                                                     | PUB  |     5 | e2 2, e2\* 3                                   |
| 42  | `isMediaBlock`            | `@agentick/spec`                                                               | PUB  |     5 | e2 5                                           |
| 43  | `LocalEventBus`           | `@agentick/runtime`                                                            | IMPL |     5 | e2 1, mcp2 1, mcp2\* 2, e2\* 1                 |
| 44  | `MemoryJournal`           | `@agentick/runtime`                                                            | IMPL |     5 | e2 1, mcp2 1, mcp2\* 2, e2\* 1                 |
| 45  | `definePrompt`            | `@agentick/prompts`                                                            | PUB  |     5 | e2 5                                           |
| 46  | `ResourcesHarness`        | `@agentick/resources`                                                          | IMPL |     5 | mcp2 3, mcp2\* 2                               |
| 47  | `TaskInfo`                | `@agentick/spec`                                                               | PUB  |     4 | app 1, ec 1, app\* 1, ec\* 1                   |
| 48  | `foldProgress`            | `@agentick/client-core`                                                        | PUB  |     4 | ec 2, app\* 1, ec\* 1                          |
| 49  | `WireRpcError`            | `@agentick/spec`                                                               | PUB  |     4 | api 4                                          |
| 50  | `AppHarnessProtocol`      | `@agentick/spec`                                                               | IMPL |     4 | api 2, e2 2                                    |
| 51  | `WireExtension`           | `@agentick/spec`                                                               | EXT  |     4 | api 3, e2 1                                    |
| 52  | `PromptDeclarationRecord` | `@agentick/spec`                                                               | PUB  |     4 | api 2, api\* 2                                 |
| 53  | `GatewaySessionRecord`    | `@agentick/spec`                                                               | EXT  |     4 | api 2, api\* 1, e2\* 1                         |
| 54  | `reasoning`               | `@agentick/spec/blocks`                                                        | PUB  |     4 | api\* 2, ec 1, ec\* 1                          |
| 55  | `ExecutionTarget`         | `@agentick/spec`                                                               | EXT  |     4 | e2 3, e2\* 1                                   |
| 56  | `defineConnector`         | `@agentick/connector`                                                          | EXT  |     4 | e2 4                                           |
| 57  | `AppInstaller`            | `@agentick/spec`                                                               | EXT  |     4 | e2 2, e2\* 2                                   |
| 58  | `renderTemplate`          | `@agentick/compiler-react`                                                     | PUB  |     4 | e2\* 4                                         |
| 59  | `Section`                 | `@agentick/compiler-react`                                                     | PUB  |     4 | e2 3, e2\* 1                                   |
| 60  | `useSession`              | `@agentick/compiler-react`                                                     | PUB  |     4 | e2 4                                           |
| 61  | `LocalInbox`              | `@agentick/runtime`                                                            | IMPL |     4 | mcp2 1, mcp2\* 2, e2\* 1                       |
| 62  | `SessionHarnessProtocol`  | `@agentick/spec`                                                               | IMPL |     3 | e2 3                                           |

**What the list says.**

- The top of the list is tool definitions, content blocks, store protocols and the MCP server
  extension surface. All of these are stable contracts.
- Implementation-shaped symbols appear from rank 17 down, at single-digit counts. The danger is in
  how they are _used_ (§3.3), not in how often they are imported.

---

## 3. Classification

### 3.1 The three tiers

The tiers follow `north-star.md` §2 and `foundation-proposal.md` §9.12.

- **PUBLIC.** Data, wire, client handles, content blocks, errors, hooks as adopter callbacks,
  leaf protocols, `createApp` / `createTool` / compilers and their components.
- **EXTENSION.** Store protocols and records, `StoreCtx`, transports, installers (`AppExtension`,
  `SessionExtension`, `WireExtension`, connectors), model adapters, auth sources and authorizers,
  and the MCP server's adopter surface (`McpRequestContext`, `mcpToolExtensions`, auth stages).
- **IMPLEMENTATION.** Anything that is the current implementation's type layer:
  - `@agentick/runtime` (`BaseHarness`, `CommandHooks`, `MemoryJournal`, `LocalEventBus`,
    `LocalInbox`);
  - the journal and bus types (`OperationJournal`, `ProtocolEvent`, `EventQuery`, `EventBus`,
    `MessageInbox`);
  - the full harness protocols (`AppHarnessProtocol`, `SessionHarnessProtocol`, `GatewayHarness`,
    `AppHarnessOptions`, `CredentialsHarnessProtocol`);
  - executor payloads (`ExecuteInput`, `RunInput`, `TickInput`, `ExecutorTerminal`,
    `ToolConfirmInput`, `ToolExecutorProtocol`);
  - harness classes constructed with substrate (`ResourcesHarness`, `McpServerHarness`);
  - the compiler seam (`reactCompiler()` passed as `compiler:`).

`OperationCtx` (the prompt-render and interceptor ctx) is counted PUBLIC because prompts' `render`
receives it. `CreateSessionInput` is counted PUBLIC even though `north-star.md` §3.2 channel 6
shows it carrying the substrate.

### 3.2 Import-site tiers per project (production, v2)

| Project               | Files | PUBLIC | EXTENSION | IMPLEMENTATION | Of which Effect-typed |
| --------------------- | ----: | -----: | --------: | -------------: | --------------------: |
| `libs/ernesto-v2`     |    82 |    183 |        74 |             50 |                     6 |
| `libs/mcp-v2`         |    90 |    162 |        94 |              7 |                     4 |
| `apps/assistant-api`  |    44 |     34 |        99 |             24 |                     6 |
| `libs/ernesto-client` |    13 |     56 |         2 |              0 |                     0 |
| `apps/knowify-app`    |    13 |     56 |         2 |              0 |                     0 |

- Import tiers understate the client. Its imports are all "public", but it is bound to the
  _shape_ of the client handles (§5).
- Import tiers also understate the server. Several implementation dependencies are structural
  casts with no import (§3.3).

### 3.3 Implementation-shaped uses, with what each does

**Substrate construction and injection.** This is leak channel 2 in `north-star.md` §3.2.

| Where                                                                                    | What it does                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `libs/ernesto-v2/src/gateway/index.ts:18`, `:213-225`, `:254-255`                        | Builds `MemoryJournal` and `LocalEventBus` from the `substrate` capacities and passes `journal` and `bus` to `createGateway`. The host sets those capacities from env (`apps/assistant-api/src/v2/module.ts:105-108`, `:967`).                                                                                           |
| `apps/assistant-api/src/v2/services/postgres-operation-journal.ts:45`                    | A Postgres `OperationJournal` over the `changes` table. It implements an Effect-typed port. It is **disabled**: wire payloads carry a circular TypeORM object and the append fails (`module.ts:131`, `:968-973`).                                                                                                        |
| `libs/mcp-v2/src/server.ts:20`, `:296-303`, `:308`, `:370`                               | Constructs `MemoryJournal`, `LocalEventBus` and `LocalInbox` itself. Then builds `new ResourcesHarness(id, journal, bus, inbox)` and `new McpServerHarness(id, journal, bus, inbox, {...})`. The handle re-exports `journal` and `bus` (`:189-190`).                                                                     |
| `libs/ernesto-v2/src/apps/ernesto/sitemap-store.ts:81-157`                               | `SitemapHarness extends BaseHarness`. It takes `installer.substrate.{journal,bus,inbox}` and `inheritedFrom(installer)` (`:146-157`), registers two `exposure: "wire"` commands whose handlers return `Effect` (`:104-123`), and overrides `handleMessage` (`:125-128`). This is the deepest single coupling in Knowify. |
| `libs/ernesto-v2/src/apps/{ernesto,curator,comms-ingestion}/index.ts:284`, `:65`, `:151` | `compiler: reactCompiler()`: the compiler seam (channel 3).                                                                                                                                                                                                                                                              |
| `libs/ernesto-v2/src/apps/ernesto/index.ts:85`, `:330-332`                               | Passes `modelExecutor` through, and `toolExecutor: { initialToolGroups }`. These are executor options on the app.                                                                                                                                                                                                        |

**Interceptors whose payloads are executor internals.** This is channel 4. `CommandHooks` comes
from `@agentick/runtime`, not from the spec.

| Where                                                                  | Hook and payload                                                                                                                                                                                      |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `libs/ernesto-v2/src/apps/ernesto/hooks/media.ts:265-289`              | `onModelGenerate` / `onModelGenerateStream`. Casts `input as ExecuteInput<LanguageModelInput>` and rewrites `targetInput.messages` to resolve media references. The return is cast `as CommandHooks`. |
| `libs/ernesto-v2/src/apps/ernesto/hooks/large-results.ts:79-105`       | `onToolDispatch`. Casts `DispatchInput` / `DispatchResult` and rewrites oversized tool results into stored files.                                                                                     |
| `libs/ernesto-v2/src/extensions/tool-search/with-tool-search.ts:65-74` | `onLoopTick`. Casts `TickInput` and overwrites `allowedTools`, which is the loop executor's per-tick input.                                                                                           |
| `libs/ernesto-v2/src/apps/ernesto/degradation-events.ts:26-65`         | `onAfterModelGenerate(Stream)`. Reads `ExecutorTerminal<LanguageModelExecutionResult>.result.finishMetadata.fallback` and appends an `event` entry to the session timeline.                           |
| `libs/ernesto-v2/src/apps/ernesto/hooks/standing-grants.ts:7-13`       | `onToolConfirm` middleware over `ToolConfirmInput`. Auto-grants confirmations Knowify has stored.                                                                                                     |
| `libs/ernesto-v2/src/apps/ernesto/hooks/reflection.ts:654-669`         | `onAfterSessionSend`. Waits on `handle.result`, then runs a title/recap pass.                                                                                                                         |
| `libs/ernesto-v2/src/apps/ernesto/hooks/round-trips.ts:40-45`          | `roundTripRecorder` from `@agentick/session`. This is a diagnostic.                                                                                                                                   |
| `libs/ernesto-v2/src/apps/ernesto/hooks/residency-debug.ts:31-68`      | `onAppCreateSession` / `onAppEvictSession` / `onAppResumeSession`. This is a diagnostic.                                                                                                              |
| `libs/ernesto-v2/src/apps/ernesto/hooks/usage-limits.ts:9`, `:63`      | `CommandGuards["sessionSend"]`. Reads `ctx.spawnPath` and `ctx.parentSessionId`.                                                                                                                      |

**Reaching past the session protocol.** `installer.app.getSession(id)` returns the protocol. Knowify
casts it to what the concrete class has.

| Where                                                                             | What it casts to                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `libs/ernesto-v2/src/apps/ernesto/hooks/reflection.ts:630-635`                    | `SessionHarness` (the concrete class from `@agentick/session`), for `reflect`, `setMeta` and `timeline`. The in-code comment says "The registry answers the PROTOCOL, which carries neither `reflect` nor `setMeta` nor `timeline`". |
| `libs/ernesto-v2/src/extensions/tool-search/with-tool-search.ts:27`, `:41`, `:69` | `{ toolExecutor?: ToolExecutorProtocol }`. The comment at `:26` says it is "on the concrete session but not (yet) on its protocol".                                                                                                  |
| `libs/ernesto-v2/src/apps/ernesto/degradation-events.ts:16-18`, `:40`             | `{ timeline?: { append(...) } }`                                                                                                                                                                                                     |
| `libs/ernesto-v2/src/apps/ernesto/tools/notify-user.ts:61-67`, `:98-104`          | Captures `getSession` in an `AppExtension` so a tool can publish to a session channel. The reason is `ctx.emit` going nowhere in this version (`:13-27`, `TODO(ctx-emit)`).                                                          |
| `apps/assistant-api/src/v2/module.ts:239-247`                                     | Casts the whole `GatewayHarness` to `{ journal, bus }` to read `metrics()` off protected members. The comment calls it "reaching past the API on purpose".                                                                           |

**Gateway and app members that are not user verbs.**

- `gateway.hook(...)` is a `BaseHarness` member. It is used at `libs/ernesto-v2/src/gateway/index.ts:261`
  and `apps/assistant-api/src/v2/module.ts:1227-1229`. That is why `ErnestoGateway.gateway` is typed
  as the concrete `GatewayHarness` (`gateway/index.ts:143-151`).
- `app.onSessionCreate` is used as a veto at `module.ts:1221`.
- `gw.gateway.credentials`, a `CredentialsHarnessProtocol`, is used at `module.ts:946-950`.
- `ErnestoApp` and `ErnestoGateway` re-export the raw `app: AppHarnessProtocol` and
  `createSession(): Promise<SessionHarnessProtocol>` (`libs/ernesto-v2/src/app.ts:58`, `:65`;
  `gateway/index.ts:137-151`).
  - The doors exist, but they leak the full protocols to every host.

**Operation event stream (journal and bus shape).** These are telemetry consumers.

- `apps/assistant-api/src/v2/tracking/start-projection.ts:29-31`, `:67`;
  `changes-journal.ts:32`, `:41`; `execution-failures.ts:26`.
  - They iterate `app.events({ phase })` over `ProtocolEvent`.
  - They hardcode internal operation names: `"loop:run-execution"`,
    `"loop:command:run-execution"` (`execution-failures.ts:13`), `"tool:command:dispatch"` and
    `"mcp:command:call-tool"` (`op-attributes.ts:16-17`).
  - A rename in the runtime breaks these silently: no type error, just missing telemetry.
- In their favour: Knowify already narrowed the dependency to its own interface,
  `OperationEventSource` (`start-projection.ts:29-31`).

**Splitting `createTool` output by its internal shape.**

- `libs/ernesto-v2/src/apps/ernesto/tools/index.ts:245-248` splits each `CreatedTool` into
  `declaration` plus a `handlerRef → handler` map, and passes them as the `tools` / `toolHandlers`
  app options.
- `with-tool-search.ts:47-56` does the same through `installer.registerToolHandler` and
  `registerExtensionTool(toRegistration(...))`.

**Client side.**

- `apps/knowify-app/app/src/ui/components/k-assistant-v3/conversation.service.ts:184-193` detects a
  veto by `_tag === 'OperationOutcomeError'`, which is the runtime's Effect error class name.
- `thread-list-source.ts:237`, `:277` and `conversation-branches.ts:235`, `:255`, `:277` subscribe to
  gateway operation events (`sessionPersistEventQuery()`, `sessionStatusEventQuery()`). The thread
  list learns "a conversation was saved" from the `session:persist` operation's terminal event.
- `context-preview/formatted-input.component.ts:5-8` renders `session.dryRun()`'s
  `LanguageModelInput`, which is the model adapter's input shape.

---

## 4. Effect exposure

| Kind                                                   | Count | Where                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------ | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `import … from "effect"` in Knowify v2 source          |     2 | `libs/ernesto-v2/src/apps/ernesto/sitemap-store.ts:27` (`Effect`); `apps/assistant-api/src/v2/services/postgres-operation-journal.ts:1` (`Effect`, `Stream`; disabled code)                                                                                                                                                                           |
| Knowify code producing Effect values for agentick      |     2 | sitemap command handlers and `handleMessage` (`sitemap-store.ts:107-128`); the journal's `append` / `lookupTerminal` (`postgres-operation-journal.ts:47` onward)                                                                                                                                                                                      |
| Knowify code receiving Effect values from agentick     |     0 | no `.fx` anywhere in Knowify v2 code (grep for `\bfx\b` and `.fx.`); no `Stream` consumed (`app.events` and `handle.events()` are `AsyncIterable`)                                                                                                                                                                                                    |
| Tool handlers returning Effect                         |  0/68 | 28 server tools in `libs/ernesto-v2`, 35 in `libs/mcp-v2`, 4 client tools in `libs/ernesto-client`, 1 in `apps/knowify-app`: all `async`                                                                                                                                                                                                              |
| Effect error-union discriminants read                  |     4 | `libs/ernesto-v2/src/apps/ernesto/model.ts:224-232` (`ExecuteErrorChannel`, `error._tag === "MalformedModelOutput"`); `libs/ernesto-client/src/conversation.ts:312` (`stopCause.error._tag`); `conversation.service.ts:189` (`'OperationOutcomeError'`); `chat-mapping.ts:324-340` (headline per `_tag`)                                              |
| Types with Effect in their signature, imported         |    16 | sites listed in §3.2's last column: `OperationJournal`, `JournalError`, `JournalReadFrom`, `TerminalEvent`, `Maybe`, `CompiledMatcher` (the disabled journal); `BaseHarness`, `HandlerError`, `MessageHandlerError`, `OperationJournal` (sitemap, gateway door); `ExecuteErrorChannel`; `ResourcesHarness` ×3, `McpServerHarness` (mcp-v2)            |
| `StoreCtx` (carries an optional Effect `Stream` field) |    38 | Knowify reads only `ctx.principal` (and `tenantId` / `userId` / `claims` in the old `stores/` dir). It never reads the journal stream. It fabricates `StoreCtx` with casts in 4 places: `apps/assistant-api/src/v2/knowify-user-context.ts:30`, `knowledge/attribution.ts:35`, `history-search.ts:78`, `libs/ernesto-v2/src/apps/curator/index.ts:41` |

**Package hygiene.**

- `libs/ernesto-v2/package.json:44` declares `effect: ^3.22.0`.
- `apps/assistant-api` imports `effect` without declaring it. It resolves only through
  `shamefully-hoist=true` (`.npmrc:8`, root `node_modules/effect` → `effect@3.22.1`).

**Judgement.**

- Effect exposure is small and concentrated. **High** confidence.
- The Effect-native public API recommended in `foundation-proposal.md` §5.4 would not reach
  Knowify's tools, client or UI. It would reach:
  - the host doors (§9.3);
  - the store adapters, if stores become Effect-typed;
  - the two files that already speak Effect.
- The v4 upgrade is a separate risk. Knowify declares Effect 3 and hands Effect 3 values to agentick
  in `sitemap-store.ts`. Once agentick is on v4, those values would come from a second Effect copy.
  **Moderate** confidence that this fails at the type level rather than at runtime; I did not test
  it.

---

## 5. The wire and the UI

### 5.1 Layers

1. **`libs/ui` chat components.**
   - No agentick imports.
   - Bound to Knowify view models, for example `ChatMessageData`
     (`libs/ui/src/components/chat/chat-message/chat-message.component.ts:43-46`).
   - Content is `{ type, … }[]`, which mirrors agentick content blocks structurally.
2. **`chat-mapping.ts`** (605 lines) maps `ConversationItem` and `ToolCallView` to those view models
   (`toChatMessage` at `:155`, `branchBadges` at `:237`, `branchMenus` at `:260`).
3. **`libs/ernesto-client`** (3,861 lines). Pure folds:
   - `foldStreamingTurn(StreamEvent…)` at `streaming-turn.ts:329`;
   - `foldCommitted(TimelineEntry[])` at `conversation.ts:589`;
   - task and channel views over `channelView` from `@agentick/client-core`.

   The outputs are Knowify types (`ConversationItem`, `StreamingTurn`, `ToolCallView`). The inputs
   are agentick types. `ConversationItem` carries agentick `ContentBlock`s as its `blocks`.

4. **`conversation.service.ts`** (2,137 lines) holds the agentick client handle and calls it
   directly.

**So the UI is not bound to agentick. The service layer is.** **High** confidence.

### 5.2 What the service layer calls

| Handle surface                                                                | Where (`k-assistant-v3/…`)                                                                                              | Wire method underneath                                                   |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `createClient({ transport: websocket(...) })`, `client.use(...)`              | `libs/ernesto-client/src/angular/client.ts:60-64`                                                                       | `initialize`                                                             |
| `client.app(id).createSession` / `.destroySession`                            | `conversation.service.ts:1399`, `:1268`                                                                                 | `app/create_session`, `app/destroy_session`                              |
| `client.gateway().getApp`                                                     | `:1074`                                                                                                                 | `gateway/get_app`                                                        |
| `client.gateway().listSessions({ internal:false, anchored:false })`           | `thread-list-source.ts:188-192`                                                                                         | `gateway/list_sessions`                                                  |
| `client.gateway().events(query)`                                              | `thread-list-source.ts:237`, `:277`; `conversation-branches.ts:277`                                                     | `sub/subscribe` (gateway scope, operation events)                        |
| `client.request('session/get')`                                               | `conversation.service.ts:1098`, `:1410`; `thread-list-source.ts:216-218`                                                | `session/get`                                                            |
| `session.send(...)` → `handle.events()`, `handle.result`                      | `:1832`, `:1849`, `:1875`                                                                                               | `session/send` + stream                                                  |
| `session.abort()`                                                             | `:2014`                                                                                                                 | `session/abort`                                                          |
| `session.timeline.list/subscribe/append/loadOlder/compact`                    | `:1536-1537`, `:1694`, `:1785`, `:2054`, `:2127`, `:821`                                                                | `sub/subscribe`, `timeline/history`, `timeline/compact`                  |
| `session.elicitations.list/subscribe`, `toolConfirmation(ask)`, `ask.decline` | `:1540-1541`, `:891`, `:1666-1667`                                                                                      | `session/respond_to_elicitation`                                         |
| `session.clientToolCalls.use(tools)`                                          | `client-tool-routing.ts:87`                                                                                             | `session/set_client_tools`, `session/respond_to_tool_call`               |
| `session.tasks.cancel`                                                        | `:833`                                                                                                                  | `tasks/cancel`                                                           |
| `session.status`, `session.onProgress`                                        | `:1513-1520`, `:1487`                                                                                                   | `sub/subscribe`                                                          |
| `session.fork(entryId)`, `session.reply(entryId)`                             | `:1193`, `:1221`                                                                                                        | `app/create_session` with `from` (`client-core/dist/handles.js:149-163`) |
| `session.dryRun()`, `session.modelInfo()`                                     | `:799`, `:1050`                                                                                                         | `session/dry_run`, `session/model_info`                                  |
| `session.skills`, `session.prompts`, `session.completions`                    | via `sessionPalette` (`libs/ernesto-client/src/palette.ts`)                                                             | `skills/list`, `prompts/list`, `prompts/render`, `completions/complete`  |
| channel views `task-status`, `task-progress`, `notice`, `reflection`          | `conversation.service.ts:1508-1511`; `libs/ernesto-client/src/tasks.ts:125`, `:172`; `notice.ts:39`; `reflection.ts:31` | `sub/subscribe` on session-tree channels                                 |

### 5.3 Knowify-augmented wire

The client and the server each declare these rows separately. There is no shared contract module.

| Row                                              | Client declaration                           | Server                                                                     |
| ------------------------------------------------ | -------------------------------------------- | -------------------------------------------------------------------------- |
| `sitemap/has`, `sitemap/declare`                 | `libs/ernesto-client/src/sitemap.ts:35-46`   | `SitemapHarness` commands, `exposure: "wire"` (`sitemap-store.ts:104-123`) |
| `feedback/submit`, `feedback/retract`            | `libs/ernesto-client/src/feedback.ts:16-33`  | `apps/assistant-api/src/v2/wire/feedback-wire.ts:45-50`                    |
| `seen/mark`                                      | `libs/ernesto-client/src/seen.ts:12-18`      | `seen-wire.ts:44-48`                                                       |
| `usage/period`                                   | `libs/ernesto-client/src/usage.ts:36-40`     | `usage-wire.ts:34-38`                                                      |
| `MessageSource.slack`                            | none                                         | `libs/ernesto-v2/src/connectors/slack.ts:25-35`                            |
| `ToolCtxExtensions.foreground` (client tool ctx) | `k-assistant-v3/client-tool-routing.ts:8-13` | none                                                                       |
| channels `notice`, `reflection`                  | `notice.ts`, `reflection.ts`                 | `notify-user.ts:40`, `reflection.ts:487`                                   |

All eight wire and message-source blocks use `declare module "@agentick/spec" { interface … }`.

- On `feat/crossings` (commit `f7d3f5d21`, not in `next.226`), these interfaces became global
  `Agentick.*` interfaces, and the spec exports them as type aliases
  (`packages/spec/src/wire/params.ts:923-1015`).
- Every one of those eight blocks must move to `declare global { namespace Agentick { … } }`.
  `KNOWIFY-MIGRATION.md` §5a already lists this.
- **High** confidence that they stop compiling as written. Merging an `interface` into a module
  that exports a type alias of the same name is a duplicate identifier.

### 5.4 Judgement on the client

- The UI coupling is **cheap to isolate and medium-cost to move**.
  - The folds already emit Knowify types.
  - About 40 call sites in one service hold the handle.
- The real exposure is the handles' **behaviour**: window semantics, single-consumer
  `handle.events()`, status as a tiebreaker for orphaned executions, optimistic append with no
  withdraw. The service encodes workarounds for each, catalogued in
  `docs/site/research/knowify-client.md` §7. Those workarounds would silently become wrong if the
  behaviour changed under an unchanged type. **Moderate** confidence.

---

## 6. Session branching

Session branching here means the agentick design that lets a session be forked from, or replied
under, an entry of another session, with each message carrying a visibility. It is ADR 100.

| Layer                        | Files and what they hold                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Schema**                   | `apps/assistant-api/src/assistant/storage/migrations/1786400000000-session_branching.ts`:<br>- replaces `parent_id` / `branched_at_seq` with `from_session_id`, `from_seq`, `is_inherited`, `is_anchored`, `is_internal` (`:17-25`);<br>- backfills (`:26-44`) and rewrites the jsonb record "because the runtime reads `from`/`internal` from it" (`:9-12`);<br>- adds an index for "conversations = not internal and not anchored" (`:55-58`).<br>Entity: `entities/session.entity.ts:104-127`, plus `from_origin_id` / `from_entry_id` (`:61-65`).                                                                           |
| **Session store**            | `store-adapters/knowify-session-store.ts`:<br>- selects and writes every branch column (`:28-29`, `:189-226`);<br>- rebuilds `SessionRecord.from = { sessionId, seq, inherited, anchored, entryId }` (`:72-82`).                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Timeline store**           | `store-adapters/knowify-timeline-store.ts`:<br>- implements the log port's `branch(target, from)` verb by **stitching**, not copying (`:142-145`, `:349-380`);<br>- the repositories read the inherited prefix through `byLineage` (`services/timeline.service.ts:216-228`, `:409-411`; `repositories/session-scoped.repository.ts`);<br>- tested in `store-adapters/__tests__/knowify-timeline-store.branching.spec.ts` and `fork-stitch.gate.spec.ts`.                                                                                                                                                                        |
| **Session index**            | `store-adapters/knowify-session-index.ts`: the thread list filters by `internal` / `anchored`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Server tools**             | `libs/ernesto-v2/src/apps/ernesto/tools/fetch-history.ts:28-34`, `:70-88` and `search-history.ts` address history by `from_seq` / `to_seq` across the stitched seq space.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Client**                   | - `conversation-branches.ts` (311 lines): `BranchChild.anchored` (`:25`), replies vs forks per entry (`:33-36`), status per branch over gateway events (`:235`, `:255`);<br>- `conversation.service.ts`: `relation(record)` (`:1124`), `showOriginOf` (`:1121-1131`), `openFork` (`:1190-1197`), `openReply` (`:1213-1225`) with the client-only "one thread per message" rule (`:1204` comment);<br>- `k-assistant-v3.component.ts:1218-1341`, `:1541-1610` (fork menu, reply drill-in, branch badges);<br>- `chat-mapping.ts:186`, `:237-276`;<br>- `thread-list-source.ts:190-192` (`{ internal: false, anchored: false }`). |
| **agentick verbs and types** | `session.fork`, `session.reply` (both `app/create_session` with `from`); `SessionFrom`, `SessionRecord.from`, `relation()`; `visibility` on entries (`model` / `internal` / `log`): `libs/ernesto-client/src/conversation.ts:358`, `:385`; `store-adapters/knowify-timeline-store.ts:445-455`.                                                                                                                                                                                                                                                                                                                                  |

### 6.1 Judgement

Knowify depends on branching **deeply, in data**. **High** confidence.

The product idea is cheap to keep: replies under a message, forks of a conversation, workers
hidden from the list. What is baked into Knowify is agentick's mechanism for it:

- **Inclusive `from.seq`, with stitched reads.** A fork's seq space continues its source's. Knowify's
  history tools address that seq space directly.
- **`anchored` as the reply/fork discriminator.** It is a column and an index predicate.
- **`internal` stored on the same edge as branches.** It marks spawned workers, so a branch and a
  worker share one edge with two flags.
- **The jsonb record kept in step for the runtime.**

If agentick revisits branching, the cost is:

- a migration (which Ryan writes and runs);
- the session and timeline store adapters;
- the history tools;
- about 5 client files.

No interface placed in front of agentick would avoid that, because the meaning of the stored rows
changes. **High** confidence.

On whether agentick is too opinionated here: **moderate** confidence that the opinionated part is
the stitched, seq-continuous inheritance plus the `internal` flag riding the branch edge. The
fork/reply distinction itself is Knowify's product. The evidence:

- The "one thread per message" rule lives only in Knowify's client.
- Knowify already has its own typed edge table, `session_links`
  (`apps/assistant-api/src/v2/entities/session-link.entity.ts`), with an anchor entry. That is the
  shape a Knowify-owned reply/fork link would take.

---

## 7. Stores and tools

### 7.1 Store adapters

**Production wiring.** `createErnestoV2Stores` (`apps/assistant-api/src/v2/store-adapters/bundle.ts`)
is wired at `module.ts:841-843` and `:1068-1090`.

| Adapter                                                  | agentick protocol (EXTENSION)                                                                      | Conformance suite run                                                                                      |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `KnowifyTimelineStore` (`knowify-timeline-store.ts:147`) | `TimelineStore`: `append`, `read`, `keys`, `delete`, `prune`, `query`, `mutate`, `branch`, history | `runTimelineStoreConformance` (`__tests__/knowify-timeline-store.spec.ts:26`)                              |
| `KnowifySessionStore` (`knowify-session-store.ts:136`)   | `SessionStore`: `put`, `get`, `list`, `delete`, `prune`, `query`, `mutate`                         | `runSessionStoreConformance` (`__tests__/knowify-session-store.spec.ts:29`)                                |
| `KnowifySessionIndex` (`knowify-session-index.ts:97`)    | `SessionIndex`: `page`                                                                             | own spec                                                                                                   |
| `KnowifyTaskStore` (`knowify-task-store.ts:32`)          | `TaskStore`                                                                                        | `runTaskStoreConformance` (`__tests__/task-store.spec.ts:54`)                                              |
| `KnowifyPromptStore`, `KnowifySkillStore`                | `PromptStore`, `SkillStore`                                                                        | yes (`prompt-store.spec.ts:48`, `skill-store.spec.ts:63`); **not wired**: no `catalog` port in `module.ts` |
| journal                                                  | `OperationJournal`                                                                                 | none; disabled (§3.3)                                                                                      |

**How far the adapters reach beyond the protocol.**

- **Calls into the framework: none found.** The adapters read only `ctx.principal` from
  `StoreCtx`, and every method is `async`. Good.
- **The schema mirrors the framework record.** The comment at `entities/session.entity.ts:52-57`
  says "One column per framework field, so the record reconstructs from the row".
  - Columns `current_execution_id`, `interrupted_execution_id` and `resume_attempts` (`:82-90`)
    hold agentick's execution-resume bookkeeping.
  - `execution_count` "doubles as the has-record discriminator" against FK stub rows that the
    timeline store creates (`:56-57`).
  - The timeline store also depends on the framework writing the session record "persist-late"
    (`knowify-timeline-store.ts:349-355`).
- **Casts.**
  - `as unknown as SessionRecord` (`knowify-session-store.ts:110`).
  - Content-block casts in the timeline store (`:59`, `:80`, `:132`, `:473`).
- **Legacy directory.** A second set of adapters sits in `apps/assistant-api/src/v2/stores/`. No
  production import of its store classes was found. Only `stores/id-mapping` and
  `stores/knowify-tool-grants` are imported (`module.ts:48-49`, `deleted-sessions.ts:45`), and its
  conformance specs still run. **Moderate** confidence that it is dead code; this is from grep only.

**Judgement.**

- Protocol-wise, the stores are the cleanest coupling Knowify has. They are tier-1 contracts in
  `north-star.md` §1, conformance-tested on both sides. **High** confidence.
- Semantics-wise, they are the most expensive. They store agentick's meaning (branch edge, resume
  state) as Knowify schema. **High** confidence.

### 7.2 Tools and prompts

| Where                 | `createTool({…})` definitions | ctx slots used in handlers                                                                                                                                                                                                                                                                                                                        |
| --------------------- | ----------------------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `libs/ernesto-v2`     |                            28 | - `ctx.sessionId` (28)<br>- `ctx.principal` (9)<br>- `ctx.tools` (4: `tool-search/tools.ts:118-139`, `tools/execute-code.ts:319`)<br>- `ctx.images` (4, `generate-image.ts`)<br>- `ctx.elicit` (`ask-user.ts:156-169`, `tryForm`)<br>- `ctx.executionId` (2)<br>- `ctx.progress` (`execute-code.ts:310`)<br>- `ctx.emit` appears only in comments |
| `libs/mcp-v2`         |                            35 | - `ctx.mcp.user` (19, via `knowifyUser(ctx)` in `ports.ts:89-126`)<br>- `ctx.mcp.connectionId` (3)<br>- `ctx.log` (4)<br>- prompts: `ctx.elicit.text` (`prompts/tm_change_order_actual_cost.ts:72-79`), `ctx.resolvedArguments`                                                                                                                   |
| `libs/ernesto-client` |                             4 | client tools `navigate_to`, `get_node_map` (`@agentick/tool-executor/client`)                                                                                                                                                                                                                                                                     |
| `apps/knowify-app`    |                             1 | `ai/services/client-tools.ts`, `tool-handlers/navigate-to.handler.ts`                                                                                                                                                                                                                                                                             |

- No handler returns Effect.
- No `use()` render-captured dependency was found.
- Prompts: 5 `definePrompt` in `libs/ernesto-v2/src/apps/ernesto/prompts/`, typed with
  `OperationCtx`. `libs/mcp-v2` has 32 `PromptDeclaration`s.
- `libs/mcp-v2` already separates logic from registration. Each tool is a `handleX(input, ctx)`
  business function plus a thin `createTool` wrapper (example:
  `tools/projects/project-close.ts`, `handleProjectClose` and `createProjectCloseTool`).
- `ctx.tasks`, `ctx.state`, `ctx.sandbox`, `ctx.resource` and `ctx.delegation` are not used in
  Knowify handlers.

**Judgement.** Tools are almost entirely PUBLIC and EXTENSION, and stable. The exception is the
`tools/index.ts:245-248` split by `CreatedTool`'s internal shape. **High** confidence.

---

## 8. Workarounds Knowify carries

| Workaround                                                                                                                                                                                                                                                               | Where                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `ctx as McpRequestContext` in every MCP tool wrapper: the handler `ctx` is not typed with the MCP facet                                                                                                                                                                  | 36 sites in `libs/mcp-v2/src` (e.g. `tools/projects/project-close.ts`, the `handler:` line)                        |
| `{ scope: {} } as unknown as StoreCtx`: host code calling stores outside the framework has no way to mint a ctx                                                                                                                                                          | 4 sites, §4                                                                                                        |
| Concrete-class casts off `getSession`                                                                                                                                                                                                                                    | §3.3, 4 files                                                                                                      |
| `as CommandHooks` on hook bags, with payloads typed `unknown` and cast to executor inputs                                                                                                                                                                                | `hooks/media.ts:289`, `hooks/large-results.ts:105`, `hooks/residency-debug.ts:72`                                  |
| Reading protected `journal` / `bus` off the gateway for metrics                                                                                                                                                                                                          | `module.ts:239-247`                                                                                                |
| `AppExtension` used only to capture `getSession`, because `ctx.emit` was not wired                                                                                                                                                                                       | `notify-user.ts:13-27`, `TODO(ctx-emit)`                                                                           |
| Feedback event appended through the live session if warm, else written straight to the DB timeline (two write paths)                                                                                                                                                     | `wire/feedback-wire.ts:288-298`                                                                                    |
| Hand-rolled `{ rootElement, options }` app config because there is no `defineApp`                                                                                                                                                                                        | `libs/ernesto-v2/src/apps/ernesto/index.ts:25-28`, `TODO(define-app)`                                              |
| `registerJsonSchemaConverter('zod', …)` as a module side effect, twice                                                                                                                                                                                                   | `apps/ernesto/index.ts:137`, `apps/comms-ingestion/index.ts:34`                                                    |
| `run.compiled as unknown as { context?: { entries? } }`: reads the compiler's output structure (test-only caller)                                                                                                                                                        | `libs/ernesto-v2/src/lib/prompt-composition.ts:160-163`                                                            |
| `client.gateway().events(query as never)`                                                                                                                                                                                                                                | `conversation-branches.ts:277`                                                                                     |
| Veto detection by Effect error class name                                                                                                                                                                                                                                | `conversation.service.ts:184-193`                                                                                  |
| `effect` imported without a manifest entry                                                                                                                                                                                                                               | §4                                                                                                                 |
| Exact pins on `1.0.0-next.226` across 62 manifest lines; v1 on a separate `^0.15` catalog                                                                                                                                                                                | §2.1                                                                                                               |
| Client-side workarounds for handle behaviour (reconnect loop, `stampCreationApp`, `executionId` read from the fold, 300 ms settle timer, `TODO(agentick-op-filter)`, `TODO(session-busy-compaction)`, `TODO(refused-send-echo)`, `TODO(connection-scoped-declarations)`) | `docs/site/research/knowify-client.md` §7; current lines `conversation.service.ts:1480`, `:1674`, `:1901`, `:1357` |

No patched packages and no copied agentick source were found. `pnpm-workspace.yaml` and the root
`package.json` have no agentick overrides, and there is no `patches/` entry for it.

---

## 9. Analysis

### 9.1 Coupling score per project

"Deep uses" counts the non-import implementation-shaped sites from §3.3 and §8.

| Project                       | PUBLIC | EXTENSION | IMPLEMENTATION | Effect-typed | Deep uses | Verdict                                                                                                                                                          |
| ----------------------------- | -----: | --------: | -------------: | -----------: | --------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `libs/ernesto-v2`             |    183 |        74 |             50 |            6 |       ~25 | **Entangled at the edges.** The agent tree, tools and prompts are public. Hooks, extensions, the sitemap harness and the gateway door are implementation-shaped. |
| `libs/mcp-v2`                 |    162 |        94 |              7 |            4 |  36 casts | **Decoupled per tool; coupled at one file.** `server.ts` builds the substrate and harnesses. Everything else uses the MCP extension surface.                     |
| `apps/assistant-api` (v2)     |     34 |        99 |             24 |            6 |       ~12 | **Extension-heavy, as a host should be.** The implementation uses are telemetry and gateway hooks. The real cost is the schema (§6, §7.1).                       |
| `libs/ernesto-client`         |     56 |         2 |              0 |            0 |         1 | **Decoupled by type, coupled by input shape.** Folds over `StreamEvent` and `TimelineEntry`.                                                                     |
| `apps/knowify-app` (v3 panel) |     56 |         2 |              0 |            0 |         3 | **Service layer bound to the client handles.** The UI below it is clean.                                                                                         |

### 9.2 Break matrix: what each proposed change breaks today

Confidence applies to the claim that the listed files break. Where the proposal leaves a detail
open, that is marked.

| Proposed change                                                                       | Breaks in Knowify                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Confidence             |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| **Effect-native public API, no facades** (`foundation-proposal.md` §5.4 option i)     | - **Host doors:** `libs/ernesto-v2/src/app.ts:109-119`, `gateway/index.ts:242-285`, `apps/assistant-api/src/v2/module.ts:1210-1275`, `curator.ts:22`, `email-classifier.ts:140`.<br>- **Server code awaiting session methods:** `hooks/reflection.ts:412-487`, `:550`; `notify-user.ts:103`; `degradation-events.ts:41`; `wire/feedback-wire.ts:288-290`.<br>- **Store adapters, if stores are Effect-typed:** the four wired adapters (§7.1), every method.<br>- **Not hit:** tools, tool handlers and the browser client (the proposal keeps them plain). Interceptor callbacks are "adopter callbacks coming in", so probably plain, but the proposal does not say.                                                                                                                                                                                                                                                             | moderate               |
| **Narrowed `Session` / `App` / `Gateway`** (§9.12)                                    | - `gateway.hook`: `gateway/index.ts:261`, `module.ts:1227`.<br>- `GatewayHarness` and `AppHarnessProtocol` / `SessionHarnessProtocol` in the door types: `app.ts:58`, `:65`; `gateway/index.ts:137-151`; `feedback-wire.ts`, `seen-wire.ts` (`getApp`).<br>- `app.events` telemetry: `tracking/start-projection.ts`, `changes-journal.ts`, `execution-failures.ts`.<br>- `app.onSessionCreate`: `module.ts:1221`.<br>- `gateway.credentials`: `module.ts:946-950`.<br>- The protected substrate cast: `module.ts:239-247`.<br>- The `getSession` casts: `reflection.ts:630-635`, `with-tool-search.ts:41`, `:69`, `degradation-events.ts:40`, `notify-user.ts:65`.<br>- Some of these may survive as user verbs (`onSessionCreate`, `events`, `credentials`); `toolExecutor` and `reflect` will not unless named.                                                                                                                  | high                   |
| **`createApp` loses substrate, executor, compiler and `interceptorParent` injection** | - `gateway/index.ts:213-225`, `:254-255` (journal, bus) and the `substrate` capacity option it exposes to the host (`module.ts:105-108`, `:706`, `:967`).<br>- `compiler: reactCompiler()` ×3.<br>- `modelExecutor` and `toolExecutor` options: `apps/ernesto/index.ts:85`, `:330-332`.<br>- `libs/mcp-v2/src/server.ts:296-308`, `:370`, `:189-190`.<br>- `sitemap-store.ts:146-157`.<br>- The disabled Postgres journal needs a new home at the deployment edge.<br>- Tests: `libs/mcp-v2/src/__tests__/wire-extensions.spec.ts:106-108`, `:289-290`; `identity-and-negotiation.spec.ts:317-322`; `libs/ernesto-v2/src/apps/ernesto/__tests__/sitemap-store.spec.ts:82-84`.                                                                                                                                                                                                                                                      | high                   |
| **Keyed asks**                                                                        | - `ask-user.ts:156-169` survives if `ctx.elicit` keeps its methods and the key is positional. Its handler only asks, so a re-run is safe.<br>- `standing-grants.ts` (`onToolConfirm` over `ToolConfirmInput`) breaks if confirmations become asks with a new payload.<br>- Client: `pending-dock/pending-request.ts` and `conversation.service.ts:891`, `:1540-1541`, `:2026` break if `ClientElicitationHandle` or `toolConfirmation()` change shape.<br>- `mcp-v2` prompt elicitation (`tm_change_order_actual_cost.ts:72-79`) is the same kind of call as `ask-user`.                                                                                                                                                                                                                                                                                                                                                           | moderate               |
| **Resumable executions**                                                              | - **Session store:** a durable record of pending asks and suspension needs columns and a migration next to `current_execution_id` / `interrupted_execution_id` / `resume_attempts` (`session.entity.ts:82-90`). The conditional write the proposal adds to the store protocol (§6.2 point 8) becomes a new method `KnowifySessionStore` must implement.<br>- **Timeline order:** writing the assistant entry before dispatch, with tool entries in completion order, changes what `foldCommitted` / `foldTimeline` assume (`libs/ernesto-client/src/conversation.ts:17-33` rules, `:589`). It also touches the timeline store's `recompose` (`knowify-timeline-store.ts:384`) and `feedback-wire.ts:133` (`readExecution`).<br>- **UI status mapping:** `input_required` as "suspended" changes `branchStatusOf` (`conversation-branches.ts:38-42`) and `serverBusy`.<br>- **Diagnostics:** `residency-debug.ts` (eviction hooks). | moderate               |
| **One answer verb** (`session/answer`)                                                | - Knowify never names `session/respond_to_elicitation` or `session/respond_to_tool_call` directly; grep finds only handle calls.<br>- It breaks only if the client handles change their methods, in which case the same client sites as keyed asks break.<br>- Knowify's own rule "a new message declines pending confirmations" (`conversation.service.ts:1661-1667`) matches the proposal's supersede rule (§6.4), and becomes redundant.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | high (no direct break) |
| **MCP SDK v2 / MCP 2026**                                                             | - `libs/mcp-v2` everywhere it touches `@agentick/mcp/server`: 89 production import sites, plus 2 in the host.<br>- If agentick keeps `McpRequestContext`, `mcpToolExtensions`, `bearerTokenAuth`, `httpMiddlewareTransport` and `inMemoryServerTransport` stable over the new SDK, the break shrinks to `server.ts` and the host mount (`module.ts:641-720`, `:1369-1379`), plus Ernesto's in-process MCP client (`module.ts:860-891`).<br>- Product-level: older MCP clients lose the GET stream, resource subscribe and resumability under stateless legacy serving (`foundation-proposal.md` §9.4).                                                                                                                                                                                                                                                                                                                             | moderate               |
| **Branching redesign**                                                                | §6 in full: the migration, `session.entity.ts`, both store adapters, `timeline.service.ts`, `session-scoped.repository.ts`, `knowify-session-index.ts`, the history tools, and five client files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | high                   |
| **Already queued on `feat/crossings`** (not in the list above, but the next publish)  | - The 8 module-augmentation blocks (§5.3).<br>- `rootElement` → `root`, `permissiveAuthorizer` deleted, `GroupInfo` → `ToolGroupInfo`, `useSession` → `useSessionInfo`, narration off by default.<br>Full list: `docs/site/KNOWIFY-MIGRATION.md` §1-§5a.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | high                   |

### 9.3 Where the seam should go

**The strongest case against my recommendation is "build the facade".** A Knowify-owned
`AssistantRuntime` interface with agentick as one implementation would make every agentick change
a one-adapter change. Three facts weaken it:

1. **The expensive breaks are semantic.**
   - Branching meaning, timeline write order and resume state live in Postgres rows and in what
     the UI renders.
   - A facade translates calls. It does not translate the meaning of stored data.
   - A branching redesign costs a migration with or without a facade.
2. **A facade over agentick's public verbs re-declares them.**
   - That means sessions, sends, streams, timeline windows, asks, tasks, channels, branches, tool
     registration and stores. Ryan would own two copies of the same surface.
   - The likely outcome is a lowest-common-denominator API that hides the reason Knowify uses
     agentick: reactive context, the interceptors, the wire.
3. **The implementation-shaped uses cannot be hidden behind a neutral interface.**
   - Rewriting model input for media, rewriting `allowedTools` per tick, and auto-granting
     confirmations are agentick-specific behaviour.
   - They can be **quarantined**, not abstracted.

Recommendation: **three narrow Knowify-owned seams plus one quarantine.** **Moderate** confidence.

**Seam 1: the host door (cheap).** `ErnestoGateway` becomes a closed interface. The host stops
receiving the raw `app` and `gateway`.

```ts
// libs/ernesto-v2 — Knowify-owned
interface ErnestoHost {
  createSession(args: CreateErnestoSessionArgs): Promise<{ readonly sessionId: string }>;
  mountApp(spec: ErnestoAppSpec): Promise<void>; // curator, email classifier
  vetoSessionCreate(
    check: (s: { sessionId: string; principal?: string }) => Promise<string | undefined>,
  ): void;
  guardDestroy(
    check: (s: { sessionId: string; identity?: IngressIdentity }) => Promise<void>,
  ): void;
  operations(filter: { phase: "requested" | "terminal" }): AsyncIterable<ErnestoOperation>; // Knowify's own record
  credentials(): CredentialsAccess; // the kauth slice
  metrics(): { journal: LogMetrics; bus: LogMetrics };
  close(): Promise<void>;
}
```

- **What moves behind it:**
  - `module.ts:753-1275` stops touching `.app` and `.gateway`.
  - `curator.ts`, `email-classifier.ts`, `deleted-sessions.ts` and `tracking/*` take `ErnestoHost`.
  - The hardcoded operation names move into the one adapter that maps runtime operations to
    `ErnestoOperation`.
- **Estimate:** about 10 files, mostly mechanical. **Moderate** confidence.
- **What it buys:** the Effect-native API, the narrowed `App` / `Gateway` and the substrate removal
  all become edits inside `libs/ernesto-v2/src/{app,gateway}`.

**Seam 2: the client conversation port (medium).** Move every handle call out of
`conversation.service.ts` into an adapter in `libs/ernesto-client`, behind a Knowify interface.

```ts
interface ConversationPort {
  open(sessionId: string): Promise<ConversationSession>;
  create(): Promise<ConversationSession>;
  destroy(sessionId: string): Promise<void>;
  threads: ThreadSource; // list, get, watch (already exists: THREAD_LIST_SOURCE)
}
interface ConversationSession {
  readonly committed: Readable<readonly ConversationItem[]> & {
    loadOlder(n: number): Promise<{ done: boolean }>;
  };
  send(input: ErnestoSend): { turn: Readable<StreamingTurn>; result: Promise<TurnOutcome> };
  abort(): Promise<void>;
  readonly asks: Readable<readonly Ask[]>; // Ask = { key, kind, payload, answer(r), decline(reason) }
  readonly tasks: Readable<TaskBoard>;
  cancelTask(id: string): Promise<void>;
  readonly status: Readable<"idle" | "running" | "attention">;
  branch(entryId: string | undefined, as: "fork" | "reply"): Promise<string>;
  preview(): Promise<ContextPreview>;
  modelInfo(): Promise<ModelFacts>;
  // Knowify verbs: sitemap, feedback, seen, usage
}
```

- **What moves:**
  - about 40 call sites out of `conversation.service.ts`;
  - `client-tool-routing.ts`, `conversation-branches.ts`, `thread-list-source.ts` (which already
    has a Knowify interface, `THREAD_LIST_SOURCE`), and `formatted-input.component.ts`.
- **Already done:** the folds emit Knowify types.
- **Main cost:** the handle-behaviour workarounds (§5.4) move into the adapter as they are. They
  still exist; they are just in one place.
- **What it buys:** keyed asks, one answer verb and any client handle reshaping become adapter
  edits.

**Seam 3: one contract module for Knowify's wire rows (cheap).**

- Declare `sitemap/*`, `feedback/*`, `seen/mark`, `usage/period` and `MessageSource.slack` once, in
  `libs/ernesto-client`, in the global `Agentick` namespace.
- `apps/assistant-api` imports that module.
- This is also the forced migration for §5.3.

**Quarantine: `libs/ernesto-v2/src/agentick/`.**

- Move into it:
  - the interceptor files (`hooks/media.ts`, `large-results.ts`, `standing-grants.ts`,
    `round-trips.ts`, `residency-debug.ts`);
  - `degradation-events.ts`, `extensions/tool-search/with-tool-search.ts`, `sitemap-store.ts`;
  - the `getSession` lookups in `notify-user.ts` and `reflection.ts`;
  - the `tools/index.ts` split.
- Add a lint rule: `@agentick/runtime` and the concrete harness classes may be imported only there.
- The files keep their meaning. The point is a known, small blast radius: about 11 files.

**Not a seam, a decision: branching (expensive).** There are two coherent options.

- **(a) Freeze it.** Freeze agentick's branching semantics as they are for v2.0, and accept
  Knowify's schema as their first adopter.
- **(b) Own it in Knowify.**
  - Store replies and forks as Knowify `session_links` edges (`kind: 'reply' | 'fork'`, anchor
    entry).
  - Use agentick only for "start this session's model context from that session's prefix up to
    seq N".

  This makes the stitching the only framework concept Knowify depends on, but it costs a
  migration and the store and UI rewrite listed in §6.

My lean is (b) if agentick's branching is in doubt at all, because the doubt is cheapest to settle
before more UI waves land. **Low** confidence: this depends on how much of ADR 100 Ryan considers
settled.

**Not a seam: the stores.** Keep them as they are.

- They are on the most stable contract agentick has, and conformance-tested on both sides.
- When the protocol grows (the conditional write for resumable executions), the adapter is the
  right place to absorb it.
- The cost there is schema changes, which no seam removes.

### 9.4 Verdict

- **Knowify is moderately decoupled.** **Moderate** confidence.
  - The structure is better than the import count suggests:
    - ports in `libs/ernesto-v2/src/ports.ts`;
    - doors in `app.ts` and `gateway/index.ts`;
    - an agentick-free UI library;
    - pure client folds;
    - logic-first MCP tools;
    - `OperationEventSource` and `THREAD_LIST_SOURCE` as existing narrow interfaces.
  - The doors leak. They hand out raw harnesses. About 25 server sites go around them into hooks,
    concrete classes and executor payloads.
- **Two places are entangled.** **High** confidence.
  - **Persisted branching and resume semantics.** Expensive, data-level, and not fixable with an
    interface.
  - **The chat service's direct use of client handle behaviour.** Medium cost, and fixable with
    Seam 2.
- **The north-star changes mostly land on code Knowify already isolates.**
  - The Effect-native API, narrowed types and substrate removal land on the host door, `mcp-v2`'s
    `server.ts`, the sitemap harness and the hooks: about 25 files.
  - **Moderate-high** confidence that Seam 1 plus the quarantine would turn those into an adapter
    exercise rather than a Knowify-wide refactor.

---

## 10. Open questions for Ryan

1. **Branching.** Is ADR 100's mechanism settled for v2.0? That means stitched seq-continuous
   inheritance, `anchored`, and `internal` sharing the branch edge. If not, do you want Knowify to
   own replies and forks as `session_links` edges (§9.3, option b) before more UI lands on the
   current shape?
2. **Host API.** Under the Effect-native public API, will interceptor callbacks (`CommandHooks`
   bags, wire hooks, `onSessionCreate`) stay Promise-shaped "adopter callbacks"? Or do they become
   Effect too? This decides whether the quarantined hooks change twice.
3. **Which "deep" uses become user verbs?** The candidates are:
   - per-tick `allowedTools` (tool search);
   - model-input rewriting (media);
   - tool-result rewriting (large results);
   - `session.reflect`;
   - a session channel publish from a tool (`ctx.channels.publish` already on crossings, per
     `KNOWIFY-MIGRATION.md` §3);
   - gateway wire hooks.

   Each one agentick names publicly removes a Knowify cast.

4. **Operation names as telemetry contract.** Should operation names (`tool:command:dispatch` and
   the others) be a stable public vocabulary, or should Knowify's tracking map from a documented
   event type instead?
5. **Sitemap.** Should it stay a `BaseHarness` subclass? Or become a `WireExtension` like
   feedback, seen and usage, which needs no substrate and no Effect? The latter removes Knowify's
   only Effect-producing production code.
6. **`mcp-v2` substrate.** Should `createKnowifyMcpServer` keep building its own
   journal/bus/inbox, or is there an agentick door for a standalone MCP server that takes none?
   `server.ts:9-11` says it avoided `spawnStandaloneMcpServer` because the resources source must
   share the substrate.
7. **The legacy `apps/assistant-api/src/v2/stores/` adapters and the v1 lines** (`libs/ernesto`,
   `libs/mcp`, the v1 gateway, the dead `knowify-app` v1 services). Can they be scheduled for
   deletion? None is exposed to the reshaping, but each one adds to every grep and every
   migration estimate.
