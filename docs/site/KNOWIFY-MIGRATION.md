# Knowify migration: next.218 → the site-launch line

Knowify pins every v2 `@agentick/*` package at `1.0.0-next.218`, so nothing below affects it until it upgrades. Evidence and file:line references: `research/knowify-client.md` §6. Paths are relative to `nx-knowify`.

## 1. Authorization — do this first

`permissiveAuthorizer` is deleted. The old helper enforced the same-principal rule, and Knowify's tenant isolation depends on it (`libs/ernesto-v2/src/gateway/index.ts:58-66`, `apps/ernesto/guards.ts:17`).

- **Do not** rename it to a permissive helper. Anything that allows other principals' sessions opens cross-tenant access.
- **Write `knowifyAuthorizer`**, Knowify's own policy in one function: tenant isolation (`tenant:user` principals), thread ownership (today's `requireThreadOwnership` hook at `apps/assistant-api/src/v2/module.ts:1199-1206`), and anything else Knowify-specific. The framework passes each request's principal, method, target session and owner fact (`owned` / `unowned` / `lost` / `new`); the function returns allowed or refused with a reason.
- `knowifyAuthorizer` may delegate the ownership floor to `allow({ sessions: "own" })` and layer tenant rules over it. Never `allow({ sessions: "any" })`: it admits other principals' sessions.
- Decide what `unowned` and `lost` mean for Knowify (host-created sessions without a principal; owner records a store lost). Both reach the authorizer as distinct facts.
- Test: a principal from tenant A cannot read, send to or subscribe to a tenant B session over the wire.

## 2. Server: code that no longer compiles

| Change                                                                                                  | Where                                                                                                                                                                                                                                                          | Fix                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rootElement` → `root`                                                                                  | `libs/ernesto-v2/src/gateway/index.ts:275`, `apps/assistant-api/src/v2/email-classifier.ts:140`, `curator.ts:22`; `Omit<…, 'rootElement' \| 'appId'>` at `apps/ernesto/index.ts:127`, `comms-ingestion/index.ts:59`, `curator/index.ts:38` (25 mentions total) | Rename to `root`.                                                                                                                                                                                                                                         |
| Base `createGateway` takes function roots                                                               | `libs/ernesto-v2/src/gateway/index.ts`                                                                                                                                                                                                                         | Import `createGateway` from `@agentick/gateway/react`; the explicit `compiler: reactCompiler()` in each app becomes optional.                                                                                                                             |
| Core `createTool` (name unchanged)                                                                      | 34 imports from `@agentick/tool` in `libs/mcp-v2`, `libs/ernesto-v2`                                                                                                                                                                                           | None: the core name stays `createTool` (DECISIONS.md, 2026-09-28).                                                                                                                                                                                        |
| `gateway.createApp({ appId, rootElement, options })` → `gateway.createApp(root, { appId, ...options })` | `libs/ernesto-v2/src/gateway/index.ts:273`, `apps/assistant-api/src/v2/email-classifier.ts:140`, `curator.ts:22`; tests `tool-progress-wire.spec.tsx:78`, `curator-coexists.spec.ts:40`, `connectors/__tests__/sms.spec.tsx:64`                                | Positional root, flat options (no `options:` bag). The `Omit<AppHarnessOptions, 'rootElement' \| 'appId'>` app option types become `GatewayAppOptions<P, R>` from `@agentick/gateway`. `onBeforeGatewayCreateApp` hooks receive flat options plus `root`. |
| `useSession` → `useSessionInfo`                                                                         | `agent/components/{user-context,timeline,rag-context,thread-context}.tsx`                                                                                                                                                                                      | Rename.                                                                                                                                                                                                                                                   |
| `<Timeline>` render callback takes one object                                                           | `agent/components/timeline.tsx:395`                                                                                                                                                                                                                            | `{({ entries, budget, seqs }) => …}`                                                                                                                                                                                                                      |
| `McpServers`, `Resources` moved                                                                         | `agent/agent.tsx:52`                                                                                                                                                                                                                                           | `@agentick/mcp/react`, `@agentick/resources/react`.                                                                                                                                                                                                       |

## 3. Server: behaviour that changes silently

- **Narration is off by default.** Ernesto's system prompt tells the model about `_summary` (`agent/components/identity.tsx:973-995`) and the client labels read it (`streaming-turn.ts:313`, `tool-calls.ts:116-148`). Set `narrate: true` in the Ernesto app options, or drop the prompt text and the client reliance.
- **Only placed content reaches the model.** Ernesto, curator, extractor and comms agents already place `<Timeline>`; Ernesto places `<Resources />` and `<McpServers />`. comms-ingestion / email-classifier use `withMCP` without `<McpServers />`: they lose the server summary and instructions and log `UNPLACED_CONTENT`. Add `<McpServers />` where the servers' instructions matter, or place it with `render={() => null}` to exclude it deliberately.
- **Compiler warnings reach `console.warn`** in development (once per session per code and key). Route them with `onDiagnostic` if the logs should go elsewhere.

- **Compiler warning text changed; codes did not.** `MID_STREAM_SYSTEM` and the other placement warnings name the concept ("a system message") instead of `<System>`. `grounding-placement.spec.tsx:175` asserts codes only, so it is unaffected.

### Also changed, no Knowify call sites found (grep, 2026-09-29)

- `skills.run` composes one user-role message (skill body + args) instead of system + user. Ernesto has no server-side `skills.run` call today; if one is added and needs system authority, override `withSkills({ composeRun })`.
- The tool executor option `ctxExtensions` is `ctxProviders`; extensions contribute handler `ctx` slots with `installer.provideToolCtx(slot, resolve)`.
- `withState()` is deleted; `ctx.state` is installed by default.
- `<Sandbox>` needs no `withSandbox()`; sandbox tools (`Bash`, …) are core definitions from `@agentick/sandbox`. A duplicate sandbox id throws `SandboxAlreadyExistsError`.

## 4. Client (`libs/ernesto-client`, `k-assistant-v3`)

- Browser tools import `createTool` from `agentick/client` (was `@agentick/tool-executor/client`; same name): `libs/ernesto-client/src/tools/navigate_to.tool.ts:1`, `get_node_map.tool.ts:1`, `client-tool-routing.spec.ts:17`, `libs/dom-map/README.md:199`.
- `stampCreationApp` (`connection.ts:47-68`) can drop its `params` cast: `forMethod("session/send", (params, next) => next({ ...params, appId }))` from `agentick/client` types `params` as `SessionSendParams`.
- `executionId` workaround (`streaming-turn.ts:183-197`, `conversation.service.ts:218-233`) is redundant since next.218 learns the id from events; delete it.
- Stale docs: `libs/ernesto-client/README.md` "no tail-first history" gap; `k-assistant-v3/README.md` LOC and `onBusy: "queue"` claims (the code uses `steer`).
- When the chat store lands (`specs/client-store.md`), most of `ErnestoConversation` and the generic parts of `ernesto-client` move into `@agentick/client` + `@agentick/client-angular`. Migrate then, not now.

## 5. Packages and names

- The unscoped `agentick` name is v1 in Knowify (`catalog:agentick` pins `^0.15.x`; v1 `libs/ernesto` imports `from "agentick"` in ~17 files). Adopting the v2 metapackage needs a pnpm alias or removing v1 first. `^0.15` won't resolve `1.0.0-next`, so nothing breaks by accident.
- Knowify's Angular code imports the binding from `agentick/client/angular` (the metapackage subpath; `@angular/core` is an optional peer), not `@agentick/client-angular`.
- v1 client code is dead (confirmed by Ryan, 2026-09-28): `apps/knowify-app/app/src/ai/services/assistant-session.service.ts`, `feedback-controller.service.ts`, `threads-controller.service.ts`, `mcp-app-bridge.service.ts`, and the `@agentick/angular`, `@agentick/client-v1`, `@agentick/shared` dependencies. Delete them. The v1 MCP server and the v1 gateway that hosts it (`apps/assistant-api/src/v2/gateway.ts`) stay until the v2 MCP server replaces them.

## 5a. Import from `agentick`

The metapackage now carries the adopter surface Knowify reads from `@agentick/spec` and `@agentick/runtime`. Counts are import sites in `libs/{ernesto-v2,ernesto-client,mcp-v2}` and `apps/assistant-api/src/v2`.

| Knowify imports today                                                                                                                                                                                         | Import from                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `jsonSchema` (37), `toJsonSchema`, `registerJsonSchemaConverter`; `* as blocks` (46), `isMediaBlock` and the other `is*Block` guards                                                                          | `agentick` (browser code: `agentick/client`)                                      |
| `ContentBlock`, `TimelineEntry`, `StreamEvent`, `SessionMessage`, `ToolDeclaration`, `AppExtension`, `TaskInfo`/`TaskStatus`, `Cost`, `ProtocolEvent`                                                         | `agentick` (browser code: `agentick/client`)                                      |
| `GroupInfo` (11)                                                                                                                                                                                              | `ToolGroupInfo` from `agentick`; `GroupInfo` is deleted                           |
| `SessionHarnessProtocol`                                                                                                                                                                                      | `Session` from `agentick`                                                         |
| `CommandHooks` (8), `CommandGuards`, `InterceptorCtx` from `@agentick/runtime`                                                                                                                                | `agentick`                                                                        |
| `ExecuteInput<LanguageModelInput>` casts in `hooks/media.ts:274`                                                                                                                                              | type `wrap` as `NonNullable<CommandHooks["onModelGenerate"]>`; the input is typed |
| `ExecutionTarget` cast in `apps/ernesto/model.ts:201`                                                                                                                                                         | take `LanguageModelAdapter` from `agentick`; `model.target` is typed              |
| `defineWireExtension`, `WireRpcError`, `WireExtension`, `WireExtensionContext`, `IngressIdentity` (10), `AuthSource`, `Authorizer`, `IngressAuth*` errors                                                     | `agentick/server`                                                                 |
| `declare module "@agentick/spec" { interface WireMethods … }` (`ernesto-client/src/feedback.ts:16`, `seen.ts:12`)                                                                                             | `declare module "agentick/client"` (or `"agentick/server"`)                       |
| `declare module "@agentick/spec" { interface MessageSource … }` (`connectors/slack.ts:25`)                                                                                                                    | `declare module "agentick"`                                                       |
| `ClientMiddleware`, `SessionSendParams`, `ClientTransport`, `TurnBoundaryEntry`, `ToolPresentation`, `foldCost`                                                                                               | `agentick/client`                                                                 |
| `StoreCtx` (37), `SessionRecord`, `CollectionMutation`, `SeqTagged`, `EventQuery`, `SessionIndex`, `GatewaySessionRecord`, `PromptStore`, `SkillStore`, `LogQuery`, `LogMutation`, `ReadFailed`/`WriteFailed` | `agentick/stores`                                                                 |

Still not on the metapackage: `PromptDeclaration`/`OperationCtx`/`Skill` (prompts and skills are separate installs), `ConnectorSpec` (`@agentick/connector`), the journal and inbox substrate, and `SPEC_VERSION` (goes away once `scriptedAdapter` scripts tool calls).

## 6. Order

1. `knowifyAuthorizer` + the cross-tenant test.
2. The compile fixes in §2 (mechanical).
3. `narrate: true` for Ernesto; `<McpServers />` decisions for comms-ingestion.
4. Client renames in §4.
5. Upgrade, run Knowify's suites, then smoke the assistant panel end to end (send, stream, tool confirmation, reconnect, fork).
