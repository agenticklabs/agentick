# North star: can the spec and the conformance suites anchor a rebuild?

Measured on `feat/crossings` at `d87544367` (2026-10-03), working tree as-is. Every number below comes
from the scripts listed in section 8. Re-run them to refresh.

## 1. The question

A rebuild of the foundation that keeps the user-facing API would need a fixed target to rebuild
against. There are two candidates:

- `packages/spec`: about 32.5k lines of protocol types in 1,523 top-level declarations.
- The conformance suites: `packages/spec-conformance` plus each package's `conformance.ts` and
  `*-conformance.ts`. That is 46 suites, 555 `it(...)` call sites and 12.7k lines.

Can these two serve as the target, or are they shaped by the current implementation?

**Short answer.** Not as they stand.

- **The spec.** Most of it is a description of the current implementation, and the public types
  reach into that description directly. Type reachability from the `agentick` entry points marks
  **80% of spec lines as public** (26.2k of 32.5k). That includes the journal, the bus, the inbox,
  the executor protocols and the Effect-typed `fx` faces. These are public in the plain sense that
  a user's type checker sees them. No single cut separates them. Cutting the 12 channels named in
  section 3.2 still leaves 50% of spec lines public.
- **The conformance suites.** These split cleanly:
  - **Tier 1 (242 tests).** Stores, transports, wire codec, providers and client handles. These
    are rebuild-proof contracts, with three caveats noted in section 5.
  - **Tier 2 (240 tests).** Built-in harness suites. About 166 of them test user-visible behaviour
    and 74 test checkpoint, projection and Effect mechanics.
  - **Tier 3 (73 tests).** Substrate suites that a rebuild would delete.

The usable target is: tier 1, the user-visible half of tier 2 rewritten against the public API, the
metapackage tests (which include parity), and the public examples.

## 2. Method

**Public surface (roots).**

- Every export of every entry file in `packages/agentick/src/` (the `exports` map in
  `packages/agentick/package.json`): `.`, `/react`, `/react/jsx-runtime`, `/react/jsx-dev-runtime`,
  `/jsx-runtime`, `/jsx-dev-runtime`, `/server`, `/client`, `/client/react`, `/client/angular`,
  `/wire`, `/stores`, `/testing`.
- The wire protocol. That covers every member of the global `Agentick` namespace from all
  augmenting files (`WireMethods`, `WireNotifications`, `ErrorData`, `MessageSources` and the
  rest), plus every export of `spec/src/wire/{json-rpc,notifications,errors,params}.ts` and
  `spec/src/errors/codec.ts`.

**Extension-author surface (roots).**

- `ClientTransport`, `ServerTransport`, `AppExtension`, `SessionExtension`, `GatewayExtension`,
  `WireExtension`, `HookBridges`, `NamespaceSlots` and `ToolHandlerCtxExtensions`.
- Every store protocol (`Store`, `CollectionStore`, `LogStore`, `TimelineStore`, `TaskStore`,
  `SessionStore`, `PromptStore`, `SkillStore`, `ResourceStore`, `PendingRequestStore`,
  `SessionIndex`, `StoreCtx`).
- `AuthSource`, `Authorizer`, `CheckpointCapable` and `CredentialProvider`.
- `LanguageModelAdapter` and the decision adapter types.
- `createTool` and `ToolDefinition`.
- Every `with*` export of the 13 extension packages (timeline, tasks, subscriptions, skills,
  sandbox, resources, prompts, mcp, live, knobs, elicitation, completions, code).
- All 33 `augment.ts`, `wire-augment.ts` and `message-source.ts` files, so that every
  module-augmentation slot is part of the program.

**Walk.** The walk uses TypeScript 5.9's `Program` and type checker, with
`packages/agentick/tsconfig.json` as the compiler options. The program has 1,891 files, and
workspace packages resolve to their `src`.

- For every reached symbol, aliases are resolved and every declaration is walked, including
  merged augmentations. Each identifier and qualified name in a type position is followed.
- Function bodies, variable and property initializers, and `private`/`protected`/`#` class members
  are not walked. Where a signature has no annotation, its inferred type is walked through the
  checker: return types, parameters, properties of anonymous object types, type arguments, alias
  symbols and union/intersection members.
- Each top-level statement in `packages/spec/src` (excluding `__tests__`) is one declaration, and
  each is marked by the first walk that reaches it.

**Two lenses.**

- **Strict.**
  - PUBLIC: reachable from the public roots.
  - EXTENSION: reachable only from the extension roots.
  - INTERNAL: reachable from neither.
  - This answers: "which spec types would a rebuild have to reproduce verbatim to keep every
    exported type identical?"
- **Narrowed.**
  - APP: reachable from the public roots, minus the extension-author exports, with 12
    leak channels cut (section 3.2).
  - EXTENSION: reachable from the extension roots (these keep the substrate they are handed).
  - INTERNAL: the rest.
  - This answers: "what would remain public after deliberately hiding the injection seams?"

**Leakage scan.** A line scan of `spec/src/protocol/*.ts` covers non-comment lines only.

**Conformance.** The suites were parsed with the TypeScript AST. `it`/`test` call sites were
counted and their names extracted. Callers were found by grepping every `*.spec.ts(x)`.

## 3. Spec classification

### 3.1 Counts

| Lens               | Tier      | Decls | Lines (with JSDoc) | Code lines |
| ------------------ | --------- | ----: | -----------------: | ---------: |
| Strict             | PUBLIC    | 1,096 |             26,164 |     16,207 |
| Strict             | EXTENSION |     6 |                120 |         56 |
| Strict             | INTERNAL  |   421 |              6,221 |      3,332 |
| Narrowed (12 cuts) | APP       |   762 |             16,286 |      9,599 |
| Narrowed (12 cuts) | EXTENSION |   319 |              9,692 |      6,504 |
| Narrowed (12 cuts) | INTERNAL  |   442 |              6,527 |      3,492 |

Strict EXTENSION is almost empty because the metapackage already re-exports the extension-author
protocols. `/stores`, `/wire`, `/server`, `AppExtension` and `LanguageModelAdapter` are all
public entries today.

By directory:

| Dir          | Decls |  Lines | Strict PUBLIC (decls / lines) | Narrowed APP / EXT / INT (lines) |
| ------------ | ----: | -----: | ----------------------------: | -------------------------------: |
| `protocol/`  |   480 | 14,474 |                  391 / 13,092 |            5,871 / 7,306 / 1,297 |
| `data/`      |   445 |  8,822 |                   306 / 6,594 |              6,074 / 441 / 2,307 |
| `errors/`    |   219 |  3,196 |                   101 / 1,468 |                685 / 783 / 1,728 |
| `wire/`      |   174 |  2,940 |                   147 / 2,562 |                1,629 / 933 / 378 |
| `client/`    |    83 |  1,856 |                    74 / 1,738 |                1,476 / 101 / 279 |
| `guards/`    |    62 |    498 |                      28 / 136 |                    136 / 0 / 362 |
| `hooks/`     |    26 |    404 |                      19 / 285 |                   163 / 91 / 150 |
| `blocks/`    |    27 |    233 |                      26 / 223 |                     223 / 0 / 10 |
| `server/`    |     1 |     37 |                        1 / 37 |                       0 / 37 / 0 |
| `decisions/` |     4 |     33 |                        3 / 29 |                       29 / 0 / 4 |
| `version.ts` |     2 |     12 |                         0 / 0 |                       0 / 0 / 12 |

### 3.2 Why "public" is so large: the leak channels

The table below cuts each channel in turn. The columns show how many strict-PUBLIC spec
declarations and lines are then no longer reachable. Each cut on its own removes little, because
the graph is densely connected and the same internal types re-enter through other channels. All
12 together remove 261 declarations (7.1k lines). The narrowed APP lens additionally cuts the
extension-author exports, `AppSubstrate` and `ClientExtension`.

| Channel cut (what was blocked)                                                         | Decls lost | Lines lost |
| -------------------------------------------------------------------------------------- | ---------: | ---------: |
| createApp/session options: substrate injection fields                                  |         14 |        345 |
| class inheritance from runtime BaseHarness                                             |         10 |        244 |
| HookBridges (harness slot map)                                                         |          7 |        212 |
| compiler seam (createApp compiler option, CompilerFactory)                             |         19 |        280 |
| NamespaceSlots (withX config slots on createApp options)                               |          1 |         39 |
| command interceptor registry (commandInterceptor, CommandHooks/Guards)                 |          4 |        166 |
| client extension installer (ClientExtension)                                           |         13 |        138 |
| client handle extensions typed by server harness protocols                             |          1 |         23 |
| cluster option on createApp (ClusterFactory)                                           |          0 |          0 |
| `<Model>` / `model()` accepting executor protocols (`ModelSource` / `RegisteredModel`) |          3 |         23 |
| tool handler ctx slots typed as harness protocols (ToolHandlerCtxExtensions)           |          1 |         27 |
| Session/App/Gateway typed as the harness protocols                                     |         21 |      1,600 |
| ALL CUTS COMBINED                                                                      |        261 |      7,127 |

These are the channels, with the paths the walker took. Each path reads from the reached type
back to the public root.

1. **`App = AppHarness`, `Session = SessionHarnessProtocol`, `Gateway = GatewayHarness`**
   (`packages/agentick/src/index.ts`).
   - The public `Session` type is the full harness protocol. That includes the loop executor's
     write-back verbs: `applyExecutorResult`, `applyToolResults` and `appendEntry`
     (`spec/src/protocol/session-harness.ts:1116-1118`), plus `notifyLifecycle` (`:1138`),
     `prepareRequest` (`:1075`), `project` (`:1066`) and `compile` (`:1058`).
   - `App` exposes the service registry `register`/`get`/`has` (`app-harness.ts:1065-1067`) and
     `evictSession` (`:871`).
   - `AppHarness` is a class that `extends BaseHarness<"app">` (`app/src/harness.ts:969-970`), so
     every public `BaseHarness` member is part of `App`.
2. **Substrate injection on `createApp` options.** `CreateAppOptions` extends `AppHarnessOptions`
   (`app/src/create-app.ts:60`). Those options include:
   - `journal`, `bus` and `inbox` (`app/src/harness.ts:739-741`);
   - `interceptorParent?: BaseHarness` (`:873`);
   - `modelExecutor`, `compiler`, `loop` and `toolExecutor` (`:399`, `:483`, `:500`, `:621`);
   - `cluster?: ClusterFactory` (`create-app.ts:76`).

   The trace `EventBus <- ClusterParent <- ClusterFactory <- CreateAppOptions` survives after the
   other cuts.

3. **The compiler seam.** `createApp(root, { compiler: CompilerProtocol | CompilerFactory })`. The
   trace is `OperationJournal <- CompilerFactoryDeps <- CompilerFactory <- createApp`.
4. **The command interceptor registry.** The trace is
   `ToolExecutorProtocol <- RunExecutionInput <- CommandRegistry <- commandInterceptor`. The
   interceptor surface is public, and its payloads are the executors' internal input shapes.
5. **Tool handler ctx slots typed as harness protocols.**
   - `ToolHandlerCtx.tasks: TasksHarnessProtocol` (`spec/src/data/tool-handler.ts:181`).
   - `ctx.resource: Resources` (`:196`) leads to `ResourcesHarnessProtocol`, which has
     `readonly fx: ResourcesFx` (`resources-harness.ts:276`). That puts an Effect face on a user's
     tool `ctx`.
6. **The browser client's types reference server substrate.** The trace is
   `OperationJournal <- CreateSessionInput <- AppHandle <- ClientProtocol <- AGENTICK_CLIENT`
   (`client-angular`).
   - `AppHandle.createSession` takes the server's `CreateSessionInput`
     (`spec/src/client/handles.ts:129`).
   - That input carries `bus`, `inbox` and `journal` (`spec/src/protocol/app-harness.ts:93-95`).
   - This channel is still open after the 12 cuts. It is the main reason journal/bus/inbox stay
     APP in the narrowed lens.
7. **Client extension installer.** The trace is
   `EventBus <- ClientInstaller <- ClientExtension <- CreateClientOptions`.
8. **Client handle extensions typed by server protocols.** The trace is
   `KnobsHarnessProtocol <- KnobsHandle <- SessionHandleExtensions <- SessionHandle`.
9. **`<Model>` / `model()` accepts executor protocols.** `ModelOptions.model: ModelSource`
   (`compiler/src/nodes.ts:84`) can be a `RegisteredModel`, which holds
   `modelExecutor: ExecutorProtocol` (`spec/src/protocol/hook-bridges.ts:560-561`).
10. **`HookBridges`.** It is reached from `onTickStart` and the other lifecycle declarations. Every
    harness's `augment.ts` merges its full protocol into it, so all harness protocols follow.
11. **`NamespaceSlots`.** `AppHarnessOptions extends NamespaceSlots`. The `withX` config slots
    carry harness protocol types, for example `TimelineConfig` leading to
    `TimelineHarnessProtocol`.
12. **`AppExtension` / `AppInstaller`.** This is public by design, because extension authors use
    it. It hands extensions `AppSubstrate { journal, bus, inbox }` (`app-extension.ts:565-567`).
    Today, then, the extension contract is the substrate itself.

### 3.3 Per protocol file

The strict column reads PUBLIC/EXTENSION/INTERNAL. The narrowed columns read APP/EXTENSION/INTERNAL.
The line-number columns cite non-comment lines. Lines with `Effect.Effect`, `Stream.Stream`,
`Layer.Layer` or `Scope.Scope` exclude `import` lines.

| File                       | Lines | Decls | Strict P/E/I | Narrowed APP/EXT/INT (decls) | Narrowed APP/EXT/INT (lines) | `Effect`/`Stream` in signatures | `PromiseView`/`HarnessEdge` | `fx` face | Journal / `BaseHarness` / `interceptorParent` |
| -------------------------- | ----: | ----: | ------------ | ---------------------------- | ---------------------------- | ------------------------------- | --------------------------- | --------- | --------------------------------------------- |
| `agent-context.ts`         |    58 |     5 | 3/0/2        | 2/1/2                        | 23/8/17                      | —                               | —                           | —         | —                                             |
| `app-extension.ts`         |   643 |    19 | 17/0/2       | 4/13/2                       | 59/540/28                    | —                               | —                           | —         | 33, 165, 565                                  |
| `app-harness.ts`           |  1074 |    17 | 15/0/2       | 11/4/2                       | 459/531/28                   | 408                             | —                           | —         | 36, 143                                       |
| `async-stream.ts`          |    33 |     1 | 1/0/0        | 0/1/0                        | 0/32/0                       | —                               | —                           | —         | —                                             |
| `bus.ts`                   |   149 |     5 | 5/0/0        | 4/1/0                        | 102/20/0                     | 88, 107                         | —                           | —         | 60                                            |
| `channels.ts`              |    79 |     2 | 0/0/2        | 0/0/2                        | 0/0/45                       | 77                              | —                           | —         | —                                             |
| `command.ts`               |    69 |     3 | 2/0/1        | 2/0/1                        | 29/0/19                      | —                               | —                           | —         | —                                             |
| `compiler.ts`              |   690 |    32 | 26/0/6       | 11/15/6                      | 205/319/106                  | 592                             | 64, 595                     | 602       | 657                                           |
| `completions-harness.ts`   |   256 |     9 | 8/0/1        | 4/4/1                        | 76/124/20                    | 171                             | —                           | 193       | —                                             |
| `connectors-harness.ts`    |    60 |     3 | 3/0/0        | 3/0/0                        | 43/0/0                       | —                               | —                           | —         | —                                             |
| `credentials-harness.ts`   |   208 |     4 | 3/0/1        | 1/2/1                        | 90/105/4                     | —                               | —                           | —         | —                                             |
| `elicit-api.ts`            |   305 |     7 | 7/0/0        | 7/0/0                        | 282/0/0                      | —                               | —                           | —         | —                                             |
| `elicitation-harness.ts`   |   425 |     9 | 9/0/0        | 9/0/0                        | 369/0/0                      | 400                             | —                           | —         | —                                             |
| `escalation.ts`            |   110 |     4 | 4/0/0        | 0/4/0                        | 0/112/0                      | —                               | —                           | —         | —                                             |
| `event-log.ts`             |   220 |     5 | 5/0/0        | 5/0/0                        | 196/0/0                      | 214, 215, 216                   | —                           | —         | —                                             |
| `executor.ts`              |   910 |    34 | 30/0/4       | 16/14/4                      | 406/437/37                   | 560, 570, 581, 598, 599         | 46, 606                     | 614       | 873                                           |
| `factory.ts`               |    60 |     1 | 1/0/0        | 1/0/0                        | 29/0/0                       | 59                              | —                           | —         | —                                             |
| `gateway-harness.ts`       |   638 |    13 | 9/0/4        | 4/5/4                        | 65/469/49                    | —                               | —                           | —         | 22, 66                                        |
| `gateway-index.ts`         |   121 |     2 | 2/0/0        | 0/2/0                        | 0/63/0                       | —                               | —                           | —         | —                                             |
| `hook-bridges.ts`          |   609 |    33 | 21/3/9       | 12/12/9                      | 250/271/93                   | —                               | —                           | —         | —                                             |
| `identity.ts`              |    25 |     1 | 1/0/0        | 1/0/0                        | 6/0/0                        | —                               | —                           | —         | —                                             |
| `inbox.ts`                 |   108 |     4 | 4/0/0        | 4/0/0                        | 91/0/0                       | 53, 72, 89                      | —                           | —         | —                                             |
| `journal.ts`               |   141 |     6 | 6/0/0        | 6/0/0                        | 113/0/0                      | 86, 99, 112, 120                | —                           | —         | —                                             |
| `knobs-harness.ts`         |   180 |     5 | 5/0/0        | 0/5/0                        | 0/141/0                      | 96, 103, 114                    | 26, 121                     | 121       | —                                             |
| `live-harness.ts`          |   134 |     3 | 2/1/0        | 0/3/0                        | 0/118/0                      | —                               | —                           | —         | —                                             |
| `log-store.ts`             |   237 |     6 | 6/0/0        | 0/6/0                        | 0/190/0                      | —                               | —                           | —         | —                                             |
| `loop-executor.ts`         |   928 |    19 | 17/0/2       | 3/14/2                       | 110/755/19                   | 94, 98, 154, 244, 372, 834      | 32, 101                     | 106,860   | 898                                           |
| `mcp-server-harness.ts`    |   209 |     6 | 0/0/6        | 0/0/6                        | 0/0/143                      | 190                             | —                           | —         | —                                             |
| `middleware.ts`            |    82 |     3 | 3/0/0        | 3/0/0                        | 60/0/0                       | 35, 36, 54                      | —                           | —         | —                                             |
| `namespace-slots.ts`       |    40 |     1 | 1/0/0        | 0/1/0                        | 0/39/0                       | —                               | —                           | —         | —                                             |
| `paging.ts`                |    74 |     2 | 2/0/0        | 2/0/0                        | 74/0/0                       | —                               | —                           | —         | —                                             |
| `pending-request-store.ts` |   178 |     7 | 4/0/3        | 0/3/4                        | 0/99/52                      | —                               | —                           | —         | —                                             |
| `promise-view.ts`          |   105 |     2 | 2/0/0        | 0/2/0                        | 0/70/0                       | 61                              | 60, 97                      | 103       | —                                             |
| `prompts-harness.ts`       |   564 |    17 | 16/0/1       | 3/13/1                       | 165/345/26                   | 415, 434                        | —                           | 482       | —                                             |
| `prompts-store.ts`         |    70 |     2 | 2/0/0        | 0/2/0                        | 0/42/0                       | —                               | —                           | —         | —                                             |
| `render-context.ts`        |    98 |     1 | 1/0/0        | 1/0/0                        | 57/0/0                       | —                               | —                           | —         | —                                             |
| `resources-harness.ts`     |   375 |    16 | 15/0/1       | 15/0/1                       | 327/0/23                     | 243, 247, 251                   | —                           | 276       | —                                             |
| `resources-store.ts`       |   122 |     4 | 3/0/1        | 2/1/1                        | 40/34/10                     | —                               | —                           | —         | —                                             |
| `session-harness.ts`       |  1670 |    45 | 39/0/6       | 21/18/6                      | 827/704/104                  | —                               | —                           | —         | 47, 76, 1302                                  |
| `session-paging.ts`        |   169 |    11 | 0/0/11       | 0/0/11                       | 0/0/145                      | —                               | —                           | —         | —                                             |
| `session-store.ts`         |   491 |     9 | 7/0/2        | 3/4/2                        | 44/392/20                    | —                               | —                           | —         | —                                             |
| `skills-harness.ts`        |   246 |     9 | 8/0/1        | 2/6/1                        | 75/118/24                    | 181, 183, 185                   | 19, 188                     | 188       | —                                             |
| `skills-store.ts`          |    71 |     2 | 2/0/0        | 0/2/0                        | 0/46/0                       | —                               | —                           | —         | —                                             |
| `state-harness.ts`         |   157 |     6 | 6/0/0        | 1/5/0                        | 12/126/0                     | 87, 90, 96                      | 23, 103                     | 103       | —                                             |
| `store-ctx.ts`             |   118 |     3 | 3/0/0        | 0/3/0                        | 0/75/0                       | 69                              | —                           | —         | 45                                            |
| `store.ts`                 |   143 |     4 | 4/0/0        | 0/4/0                        | 0/123/0                      | —                               | —                           | —         | —                                             |
| `tasks-harness.ts`         |   615 |    15 | 12/0/3       | 11/1/3                       | 516/18/51                    | 224, 521                        | —                           | —         | —                                             |
| `tasks-store.ts`           |   284 |    10 | 10/0/0       | 7/3/0                        | 151/102/0                    | 153                             | —                           | —         | —                                             |
| `timeline-harness.ts`      |   491 |    15 | 15/0/0       | 8/7/0                        | 149/306/0                    | 310                             | —                           | 320       | —                                             |
| `timeline-store.ts`        |    38 |     1 | 1/0/0        | 0/1/0                        | 0/9/0                        | —                               | —                           | —         | —                                             |
| `tool-executor.ts`         |  1078 |    37 | 23/0/14      | 9/14/14                      | 371/423/234                  | 842, 856, 867                   | 60, 870                     | 877       | 1047                                          |

<details>
<summary>Every <code>spec/src/protocol/*</code> declaration by narrowed tier</summary>

| File                       | APP                                                                                                                                                                                                                                                                                                                                                                                       | EXTENSION                                                                                                                                                                                                                                                                                                                 | INTERNAL                                                                                                                                                                                                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-context.ts`         | AgentContext, TreeHandlerCtx                                                                                                                                                                                                                                                                                                                                                              | RenderPass                                                                                                                                                                                                                                                                                                                | AgentContextContributor, isAgentContextContributor                                                                                                                                                                                                                                            |
| `app-extension.ts`         | Extension, ExtensionBundle, AnyExtension, GatewayInstallerHost                                                                                                                                                                                                                                                                                                                            | HarnessKind, ExtensionBase, AppExtension, SessionExtension, GatewayExtension, InstallerInterceptors, BaseInstaller, AppInstaller, SessionInstaller, GatewayInstaller, AppSubstrate, AppInstallerHost, GatewayBridges                                                                                                      | AppExtensions, SessionExtensions                                                                                                                                                                                                                                                              |
| `app-harness.ts`           | CreateSessionInput, DestroySessionInput, DestroySessionResult, RunOnceInput, RunOnceResult, SessionEntry, SessionFilter, TelemetryLayer, TelemetryOptions, TelemetrySetting, IdentityScopedApp                                                                                                                                                                                            | AbortExecutionTreeInput, AbortExecutionTreeResult, AppHarnessProtocol, ServiceRegistry                                                                                                                                                                                                                                    | SessionListEntry, TelemetrySink                                                                                                                                                                                                                                                               |
| `async-stream.ts`          | —                                                                                                                                                                                                                                                                                                                                                                                         | AsyncStream                                                                                                                                                                                                                                                                                                               | —                                                                                                                                                                                                                                                                                             |
| `bus.ts`                   | SubscribeOptions, EventKey, EventBus, EventBusFactory                                                                                                                                                                                                                                                                                                                                     | ScopeNodeLease                                                                                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                                                             |
| `channels.ts`              | —                                                                                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                                                         | ChannelSeed, ChannelPublisher                                                                                                                                                                                                                                                                 |
| `command.ts`               | CommandExposure, CommandInfo                                                                                                                                                                                                                                                                                                                                                              | —                                                                                                                                                                                                                                                                                                                         | CommandDescriptor                                                                                                                                                                                                                                                                             |
| `compiler.ts`              | LifecycleEvent, LifecycleTickStart, LifecycleTickEnd, LifecycleExecutionStart, LifecycleExecutionEnd, LifecycleToolStart, LifecycleToolEnd, LifecycleModelGenerateStart, LifecycleModelGenerateEnd, LifecycleError, LifecycleCustom                                                                                                                                                       | MountScopedInput, MountInput, MountResult, UnmountInput, RerenderInput, RenderPurpose, RenderTreeInput, RenderTreeResult, RenderToStringInput, RenderToStringResult, CompilerFx, CompilerProtocol, COMPILER_ROOT, CompilerFactoryDeps, CompilerFactory                                                                    | DispatchLifecycleInput, LifecycleProjectionTarget, CollectTreeInterceptorsInput, TreeInterceptionSource, CompilerInboxMessage, isCompilerFactory                                                                                                                                              |
| `completions-harness.ts`   | CompletionResult, CompletionValues, CompletionCtx, CompletionResolver                                                                                                                                                                                                                                                                                                                     | CompletionsResolveInput, CompletionsFx, CompletionsHarnessProtocol, Completions                                                                                                                                                                                                                                           | isCompletionsInstance                                                                                                                                                                                                                                                                         |
| `connectors-harness.ts`    | ConnectorsHarnessProtocol, Connectors, ConnectorsSlot                                                                                                                                                                                                                                                                                                                                     | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `credentials-harness.ts`   | CredentialProvider                                                                                                                                                                                                                                                                                                                                                                        | CredentialsChangeEvent, CredentialsHarnessProtocol                                                                                                                                                                                                                                                                        | CredentialProviderSpec                                                                                                                                                                                                                                                                        |
| `elicit-api.ts`            | ElicitFn, ElicitOutcome, UrlElicitOutcome, UrlElicitSpec, ElicitTimeoutOption, ElicitFieldAnnotations, Elicit                                                                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `elicitation-harness.ts`   | ElicitationHints, FormElicitationRequest, UrlElicitationRequest, ElicitationRequest, ElicitationResponse, ElicitationFailure, ElicitationResult, InferOutput, ElicitationHarnessProtocol                                                                                                                                                                                                  | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `escalation.ts`            | —                                                                                                                                                                                                                                                                                                                                                                                         | EscalationHop, EscalationEnvelopePayload, EscalationOutcome, EscalationInterceptor                                                                                                                                                                                                                                        | —                                                                                                                                                                                                                                                                                             |
| `event-log.ts`             | Cursor, CompiledMatcher, CursorEvictedError, LogMetrics, EventLog                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `executor.ts`              | ExecutionScope, ExecuteInput, LanguageModelInput, LanguageModelMessageRole, LanguageModelMessage, ProviderMetadataBag, LanguageModelMessagePart, LanguageModelTool, ProviderToolWire, LanguageModelToolChoice, LanguageModelParameters, ModalityCallOptions, ImageModelAdapter, ImageModelExecutorProtocol, EmbeddingModelAdapter, EmbeddingModelExecutorProtocol                         | ProjectionError, NormalizeError, ExecutorStream, ProjectInput, NormalizeInput, RunInput, AbortExecutorInput, ExecutorFx, ExecutorProtocol, LanguageModelExecutor, DecisionModelAdapter, DecisionModelExecutorProtocol, ExecutorFactoryDeps, ExecutorFactory                                                               | isImageModelAdapter, isEmbeddingModelAdapter, isDecisionModelAdapter, isExecutorFactory                                                                                                                                                                                                       |
| `factory.ts`               | Factory                                                                                                                                                                                                                                                                                                                                                                                   | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `gateway-harness.ts`       | GatewayDestroySessionResult, GatewaySessionEntry, RemoteParentPolicy, IdentityScopedGateway                                                                                                                                                                                                                                                                                               | GatewaySubstrateParent, GatewaySessionRecord, GatewayHarnessProtocol, IngressAdmissionFailureClass, IngressAdmissionFailure                                                                                                                                                                                               | GATEWAY_ADMISSION_FAILED, GATEWAY_CAPABILITIES_CHANGED, GatewayExtensions, GatewayHarnessFactory                                                                                                                                                                                              |
| `gateway-index.ts`         | —                                                                                                                                                                                                                                                                                                                                                                                         | SessionIndexQuery, SessionIndex                                                                                                                                                                                                                                                                                           | —                                                                                                                                                                                                                                                                                             |
| `hook-bridges.ts`          | DataResolveOptions, KnobSemanticType, KnobValueType, KnobPrimitive, KnobRegistration, KnobDescriptor, LoopBridge, SessionBridge, SessionStatus, ToolBridge, RealizedModel, ModelRealizer                                                                                                                                                                                                  | HookBridges, PersistCtx, HydrateCtx, CheckpointCapable, PlacementSource, DataBridge, DataEntry, RegisteredModel, ModelSources, ModelSource, ModelBridge, ModelResolveInput                                                                                                                                                | isCheckpointCapable, BranchCtx, BranchCapable, isBranchCapable, DropCtx, DropCapable, isDropCapable, isPlacementSource, isRegisteredModel                                                                                                                                                     |
| `identity.ts`              | IdentityScoped                                                                                                                                                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `inbox.ts`                 | Unsubscribe, AskOptions, MessageInbox, MessageInboxFactory                                                                                                                                                                                                                                                                                                                                | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `journal.ts`               | JournalReadFrom, OrphanedOperation, OrphanQuery, Maybe, OperationJournal, OperationJournalFactory                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `knobs-harness.ts`         | —                                                                                                                                                                                                                                                                                                                                                                                         | KnobsSetInput, KnobsRegisterInput, KnobsDispatchInput, KnobsFx, KnobsHarnessProtocol                                                                                                                                                                                                                                      | —                                                                                                                                                                                                                                                                                             |
| `live-harness.ts`          | —                                                                                                                                                                                                                                                                                                                                                                                         | LiveStream, LiveHarnessProtocol, Live                                                                                                                                                                                                                                                                                     | —                                                                                                                                                                                                                                                                                             |
| `log-store.ts`             | —                                                                                                                                                                                                                                                                                                                                                                                         | LogFrom, SeqTagged, LogHistoryOptions, LogQuery, LogMutation, LogStore                                                                                                                                                                                                                                                    | —                                                                                                                                                                                                                                                                                             |
| `loop-executor.ts`         | LoopToolResult, TickInfo, TickResult                                                                                                                                                                                                                                                                                                                                                      | StateApplicatorFx, StateApplicator, ModelRenderContext, StepModelResolver, RunExecutionInput, LoopExecutionSink, LoopExecutionEvent, ExecutionRunResult, ExecutionTerminal, TickInput, LoopExecutorFx, LoopExecutorProtocol, LoopExecutorFactoryDeps, LoopExecutorFactory                                                 | TickEndDecision, isLoopExecutorFactory                                                                                                                                                                                                                                                        |
| `mcp-server-harness.ts`    | —                                                                                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                                                         | McpRequestContext, McpLogLevel, McpServerHarnessProtocol, McpServerConnectionInfo, McpServerErrorEffect, McpServerRegistry                                                                                                                                                                    |
| `middleware.ts`            | Middleware, GuardDecider, HarnessFx                                                                                                                                                                                                                                                                                                                                                       | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `namespace-slots.ts`       | —                                                                                                                                                                                                                                                                                                                                                                                         | NamespaceSlots                                                                                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                                                             |
| `paging.ts`                | PageRequest, CursorPage                                                                                                                                                                                                                                                                                                                                                                   | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `pending-request-store.ts` | —                                                                                                                                                                                                                                                                                                                                                                                         | PendingRequestRecord, PendingRequestQuery, PendingRequestStore                                                                                                                                                                                                                                                            | PendingRequestStoreFactory, matchPendingRequestQuery, pendingRequestExpired, pendingRequestKey                                                                                                                                                                                                |
| `promise-view.ts`          | —                                                                                                                                                                                                                                                                                                                                                                                         | PromiseView, HarnessEdge                                                                                                                                                                                                                                                                                                  | —                                                                                                                                                                                                                                                                                             |
| `prompts-harness.ts`       | PromptArgument, PromptRenderCtx, PromptDeclaration                                                                                                                                                                                                                                                                                                                                        | PromptArgumentRecord, PromptsRegisterInput, PromptsUpdateInput, PromptsRemoveInput, PromptsInvokeInput, PromptsGetInput, PromptsCompleteInput, PromptsCompleteOutcome, PromptsGetResult, PromptsFx, Prompts, PromptsHarnessProtocol, PromptDeclarationRecord                                                              | isPromptsInstance                                                                                                                                                                                                                                                                             |
| `prompts-store.ts`         | —                                                                                                                                                                                                                                                                                                                                                                                         | PromptStoreQuery, PromptStore                                                                                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                                                                             |
| `render-context.ts`        | RenderContext                                                                                                                                                                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                             |
| `resources-harness.ts`     | ResourceResolver, TemplateResolver, ResourceMeta, ResourceTemplateMeta, ResourceDescriptor, ResourceTemplateDescriptor, ResourcesListResult, ResourcesListTemplatesResult, ResourcesSnapshot, ResourcesReadInput, ResourcesListInput, ResourcesListTemplatesInput, ResourcesFx, Resources, ResourcesHarnessProtocol                                                                       | —                                                                                                                                                                                                                                                                                                                         | isResourcesInstance                                                                                                                                                                                                                                                                           |
| `resources-store.ts`       | ResourceDeclarationRecord, ResourceStoreQuery                                                                                                                                                                                                                                                                                                                                             | ResourceStore                                                                                                                                                                                                                                                                                                             | resourceDeclarationKey                                                                                                                                                                                                                                                                        |
| `session-harness.ts`       | SessionSubstrateParent, SessionMessageRole, SessionMessage, SessionMessageMetadata, TimelineEntry, EntryVisibility, MessageTimelineEntry, TurnBoundaryEntry, SendInput, SendTelemetry, OnBusy, SendMessageInput, SendResult, SessionExecutionHandle, StreamPipeToOptions, TickFailureInfo, TickFailurePolicy, SessionAbortOptions, ChannelEventMeta, SpawnContext, SpawnContextChildInput | ApplyExecutorResultInput, ApplyToolResultsInput, AppendEntryInput, ApplyResult, SessionDryRunResult, SessionCloseReason, SessionCloseInput, NotifyTickEndInput, TickEndForwardDecision, SessionHarnessProtocol, SpawnInput, ReplyInput, BranchInput, ForkInput, ChannelsHandle, ChannelHandle, RequestContext, KnobHandle | SessionSendCapability, RunnerBindable, isRunnerBindable, SessionHarnessFactoryDeps, SessionHarnessFactory, isSessionHarnessFactory                                                                                                                                                            |
| `session-paging.ts`        | —                                                                                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                                                         | DEFAULT_SESSION_PAGE_SIZE, SessionKey, keyOf, compareKeys, compareSessionRecords, sortSessionRecords, CURSOR_TAG, CURSOR_SEP, encodeCursor, decodeCursor, sessionKeysetPage                                                                                                                   |
| `session-store.ts`         | SessionFromInput, InterruptedExecution, OnInterruptedExecution                                                                                                                                                                                                                                                                                                                            | SessionFrom, SessionRecord, SessionStoreQuery, SessionStore                                                                                                                                                                                                                                                               | SessionRelation, relation                                                                                                                                                                                                                                                                     |
| `skills-harness.ts`        | Skill, SkillsSearchInput                                                                                                                                                                                                                                                                                                                                                                  | SkillsRegisterInput, SkillsUpdateInput, SkillsRemoveInput, SkillsFx, SkillsHarnessProtocol, Skills                                                                                                                                                                                                                        | isSkillsInstance                                                                                                                                                                                                                                                                              |
| `skills-store.ts`          | —                                                                                                                                                                                                                                                                                                                                                                                         | SkillStoreQuery, SkillStore                                                                                                                                                                                                                                                                                               | —                                                                                                                                                                                                                                                                                             |
| `state-harness.ts`         | StateListEntry                                                                                                                                                                                                                                                                                                                                                                            | StateSetInput, StateDeleteInput, StateUpdateInput, StateFx, StateHarnessProtocol                                                                                                                                                                                                                                          | —                                                                                                                                                                                                                                                                                             |
| `store-ctx.ts`             | —                                                                                                                                                                                                                                                                                                                                                                                         | JournalReader, StoreCtxExtensions, StoreCtx                                                                                                                                                                                                                                                                               | —                                                                                                                                                                                                                                                                                             |
| `store.ts`                 | —                                                                                                                                                                                                                                                                                                                                                                                         | Change, CollectionMutation, Store, CollectionStore                                                                                                                                                                                                                                                                        | —                                                                                                                                                                                                                                                                                             |
| `tasks-harness.ts`         | TaskStatus, TaskInfo, TaskFailure, TaskEvent, TaskWorkVerbs, TaskWorkContext, TaskWakeOutcome, TaskWakePolicy, TaskCreationInput, TaskHandle, TasksHarnessProtocol                                                                                                                                                                                                                        | Tasks                                                                                                                                                                                                                                                                                                                     | isTaskHandle, TaskRejection, isTasksInstance                                                                                                                                                                                                                                                  |
| `tasks-store.ts`           | TaskWork, TaskTransition, TaskReport, TaskElicitFactory, TaskExecutorHooks, TaskExecution, TaskExecutor                                                                                                                                                                                                                                                                                   | TaskRecord, TaskStoreQuery, TaskStore                                                                                                                                                                                                                                                                                     | —                                                                                                                                                                                                                                                                                             |
| `timeline-harness.ts`      | TimelineSnapshot, TimelineAppendInput, CompactRun, CompactRunCtx, CompactGenerate, CompactGenerateResult, CompactDecisionCtx, CompactStrategy                                                                                                                                                                                                                                             | ExecutionCursor, TimelineReplaceProjectionInput, TimelineEndTurnInput, TimelineProjectionMeta, CompactResult, TimelineHarnessFx, TimelineHarnessProtocol                                                                                                                                                                  | —                                                                                                                                                                                                                                                                                             |
| `timeline-store.ts`        | —                                                                                                                                                                                                                                                                                                                                                                                         | TimelineStore                                                                                                                                                                                                                                                                                                             | —                                                                                                                                                                                                                                                                                             |
| `tool-executor.ts`         | ToolCallScopedInput, DispatchContext, DispatchInput, DispatchResult, DispatchOptions, ToolInfo, ToolHandle, ToolsHandle, ToolConfirmationResolution                                                                                                                                                                                                                                       | ToolGroupsHandle, AbortInput, ToolSteerInput, ToolRegistration, RegisterToolInput, RespondToToolCallInput, UnregisterToolInput, RemoveBoundToolsInput, ReplaceCompilerToolsInput, ToolListFilter, ToolExecutorFx, ToolExecutorProtocol, ToolExecutorFactoryDeps, ToolExecutorFactory                                      | toRegistration, toClientToolRegistration, stripServerOnlyAnnotations, ToolLifecycleEvent, ToolDispatchRequested, ToolValidationFailed, ToolHandlerStarted, ToolHandlerCompleted, ToolHandlerErrored, ToolDispatchTerminal, ToolDispatchAborted, Tools, isToolsInstance, isToolExecutorFactory |

</details>

The full per-declaration data, covering all 1,523 declarations, both lenses, and line counts, is in
`spec-decls-narrow.json` (section 8).

## 4. Implementation leakage in the spec

Four kinds of implementation-shaped content run through `spec/src/protocol/`:

- **Effect types in signatures.**
  - These appear in 25 of 51 protocol files (tally from the line scan in section 3.3).
  - The substrate types are Effect-native end to end:
    - `journal.ts:86` (`lookupTerminal(...): Effect.Effect<Maybe<TerminalEvent>, JournalError>`)
    - `inbox.ts:53`
    - `event-log.ts:214`
    - `bus.ts:88,107`
  - Store adapters see Effect too:
    - `StoreCtx` hands the journal's read slice as `Stream.Stream<ProtocolEvent, JournalError>`
      (`store-ctx.ts:69`, importing `JournalReadFrom` from `journal.js` at `:45`).
    - `tasks-store.ts:153` accepts `Effect.Effect` as work.
  - A rebuild without Effect cannot keep these store contracts byte-identical.
- **Double faces (`PromiseView` / `HarnessEdge` / `fx`).**
  - `promise-view.ts:60,97` define the mechanism.
  - Twelve protocols carry an Effect `fx` twin next to their Promise methods:
    - `compiler.ts:595,602`
    - `executor.ts:606,614`
    - `tool-executor.ts:870,877`
    - `loop-executor.ts:101,106,860`
    - `knobs-harness.ts:121`
    - `state-harness.ts:103`
    - `skills-harness.ts:188`
    - `timeline-harness.ts:320`
    - `prompts-harness.ts:482`
    - `resources-harness.ts:276`
    - `completions-harness.ts:193`
  - `HarnessFx` (`middleware.ts:68`) is the base of every `*Fx`. The double face is an encoding of
    the current Effect-core / Promise-edge split, not a user contract.
- **Journal and substrate wiring in protocol types.**
  - `SessionSubstrateParent.journal` (`session-harness.ts:76`).
  - `SessionHarnessFactoryDeps.journal` (`:1302`).
  - `AppSubstrate.journal` (`app-extension.ts:565`).
  - `GatewayHarnessProtocol` imports the journal (`gateway-harness.ts:22`) and carries it (`:66`).
  - `app-harness.ts:143`.
  - The factory-deps types of compiler (`:657`), executor (`:873`), loop executor (`:898`) and
    tool executor (`:1047`).
  - `bus.ts:60` carries `phase?: EventPhase`, the journaled start/end event pair.
- **Implementation names.**
  - `app-extension.ts:160-165` types `interceptorParent?: unknown`. Its JSDoc says this is because
    "the nominal `BaseHarness` lives in `@agentick/runtime`". This is a hole cut in the spec to
    pass a runtime class through it.
  - `runHarnessProtocol` does not appear in any spec signature.
  - `BaseHarness` appears in spec only in comments, and in this `unknown` slot.

The spec is clean of implementation where it describes data or the wire:

- **Data and wire.**
  - `data/` content blocks and entries.
  - `wire/` envelopes and params.
  - `errors/` codec.
  - `blocks/` and `decisions/`.
- **Stores.**
  - `store.ts`, `log-store.ts`, `session-store.ts`, `skills-store.ts`, `prompts-store.ts` and
    `resources-store.ts` have no Effect, no faces and no journal references.
  - The exceptions are `store-ctx.ts` and `tasks-store.ts`, covered above.
- **Leaf protocols.**
  - `elicit-api.ts`, `paging.ts`, `identity.ts`, `gateway-index.ts` and `connectors-harness.ts`.

## 5. Conformance suites

**Tier rule.**

- **Tier 1.** The suite certifies a public or extension contract through that contract. A rebuild
  must pass it unchanged.
- **Tier 2.** The behaviour is user-visible, but the suite drives it through an internal harness or
  executor protocol. It has to be split and rewritten against the public API.
- **Tier 3.** The suite certifies the internal mechanism. A rebuild deletes or replaces it.

The test counts below are `it`/`test` call sites. Parametrized ones expand at run time.

| Suite (`run*`)                     | File                                            | `it` | LOC | Callers (packages)                                              | Protocol exercised                            |                                      Tier                                       |
| ---------------------------------- | ----------------------------------------------- | ---: | --: | --------------------------------------------------------------- | --------------------------------------------- | :-----------------------------------------------------------------------------: |
| `runStoreConformance`              | `store/src/store-conformance.ts`                |    3 | 111 | store                                                           | `Store` / `CollectionStore` / `LogStore`      |                                        1                                        |
| `runTimelineStoreConformance`      | `timeline/src/store-conformance.ts`             |   22 | 315 | timeline, timeline-fs, timeline-postgres, store                 | `TimelineStore`                               |                                        1                                        |
| `runSessionStoreConformance`       | `session/src/session-store-conformance.ts`      |   20 | 410 | session, session-store-postgres                                 | `SessionStore`                                |                                        1                                        |
| `runTaskStoreConformance`          | `tasks/src/store-conformance.ts`                |    9 | 199 | tasks, tasks-store-postgres, store                              | `TaskStore`                                   |                                        1                                        |
| `runPromptStoreConformance`        | `prompts/src/store-conformance.ts`              |    5 | 119 | prompts                                                         | `PromptStore`                                 |                                        1                                        |
| `runSkillStoreConformance`         | `skills/src/store-conformance.ts`               |    7 | 159 | skills                                                          | `SkillStore`                                  |                                        1                                        |
| `runResourceStoreConformance`      | `resources/src/store-conformance.ts`            |    7 | 135 | resources                                                       | `ResourceStore`                               |                                        1                                        |
| `runTransportConformance`          | `spec-conformance/src/transport.ts`             |   13 | 388 | 4 transports                                                    | `ClientTransport`                             |                                        1                                        |
| `runServerTransportConformance`    | `spec-conformance/src/server-transport.ts`      |    6 |  89 | 4 transports, gateway                                           | `ServerTransport`                             |                                        1                                        |
| `runIngressAuthnConformance`       | `transport/src/testing/index.ts`                |   24 | 334 | http, websocket, unix-socket                                    | `AuthSource` / ingress identity               |                                        1                                        |
| `runWireConformance`               | `spec-conformance/src/wire.ts`                  |    5 | 132 | in-process, websocket                                           | JSON-RPC frames                               |                                        1                                        |
| `runAgentickErrorConformance`      | `spec-conformance/src/errors.ts`                |    7 | 162 | spec-conformance                                                | error `_tag` registry + codec                 |                                        1                                        |
| `runClientHandleConformance`       | `client-core/src/testing/handle-conformance.ts` |   11 | 347 | tasks, tool-executor, elicitation, knobs, timeline, client-core | client handles (`subscribe`/`list`/`respond`) |                                        1                                        |
| `runCredentialProviderConformance` | `credentials/src/conformance.ts`                |   15 | 124 | credentials                                                     | `CredentialProvider`                          |                                        1                                        |
| `runSandboxProviderConformance`    | `sandbox/src/testing/conformance.ts`            |    9 | 259 | sandbox-local, -docker, -lambda                                 | sandbox provider                              |                                        1                                        |
| `runResourceMountConformance`      | `resources/src/mount-conformance.ts`            |    9 | 180 | resources                                                       | `ResourceMount`                               |                                        1                                        |
| `runCodeConformance`               | `code/src/conformance.ts`                       |   16 | 416 | code, code-host, code-secure-exec                               | code runtime provider                         |                     1 (Effect + `MemoryJournal` in fixture)                     |
| `runTaskExecutorConformance`       | `tasks/src/executor-conformance.ts`             |    4 | 144 | tasks                                                           | task executor provider                        |                                        1                                        |
| `runMediaDeclarationCheck`         | `model/src/conformance/media-declaration.ts`    |    2 | 124 | model-openai, -google, -anthropic                               | adapter media declaration                     |                                        1                                        |
| `runMcpConformance`                | `mcp/src/testing/conformance.ts`                |   29 | 953 | mcp                                                             | MCP wire interop                              |   1 (assertions); fixture wires `LocalEventBus`/`LocalInbox`/`MemoryJournal`    |
| `runClusterTransportConformance`   | `cluster/src/conformance.ts`                    |   10 | 373 | cluster, cluster-ws, -broker, -net                              | `ClusterTransport`                            | 1 by audience; contract is the bus/inbox/journal event model (substrate-shaped) |
| `runObservabilityCtxConformance`   | `spec-conformance/src/observability.ts`         |    5 | 114 | spec-conformance, gateway                                       | `ctx.log`/`trace`/`metrics` facet             |                                        1                                        |
| `runOpsCtxConformance`             | `spec-conformance/src/ops.ts`                   |    4 |  52 | spec-conformance, gateway                                       | `ctx.run`/`runner` facet                      |                                        1                                        |
| `runKnobsHarnessConformance`       | `knobs/src/conformance.ts`                      |   30 | 472 | knobs, compiler-react, spec                                     | `KnobsHarnessProtocol`                        |                        2 (18 user-visible / 12 internal)                        |
| `runStateHarnessConformance`       | `state/src/conformance.ts`                      |   29 | 457 | state, spec                                                     | `StateHarnessProtocol`                        |                                   2 (18 / 11)                                   |
| `runTimelineHarnessConformance`    | `timeline/src/conformance.ts`                   |   36 | 628 | timeline, spec                                                  | `TimelineHarnessProtocol`                     |                                   2 (19 / 17)                                   |
| `runSessionConformance`            | `spec-conformance/src/session-harness.ts`       |   14 | 589 | session                                                         | `SessionHarnessProtocol`                      |                                    2 (5 / 9)                                    |
| `runTasksHarnessConformance`       | `tasks/src/conformance.ts`                      |   17 | 381 | tasks                                                           | `TasksHarnessProtocol`                        |                                   2 (13 / 4)                                    |
| `runElicitationHarnessConformance` | `elicitation/src/conformance.ts`                |   18 | 593 | elicitation                                                     | `ElicitationHarnessProtocol`                  |                                   2 (18 / 0)                                    |
| `runSkillsHarnessConformance`      | `skills/src/conformance.ts`                     |   18 | 278 | skills                                                          | `SkillsHarnessProtocol`                       |                                   2 (16 / 2)                                    |
| `runResourcesHarnessConformance`   | `resources/src/conformance.ts`                  |    9 | 202 | resources                                                       | `ResourcesHarnessProtocol`                    |                                    2 (9 / 0)                                    |
| `runCompletionsHarnessConformance` | `completions/src/conformance.ts`                |   12 | 253 | completions                                                     | `CompletionsHarnessProtocol`                  |                                   2 (10 / 2)                                    |
| `runCredentialsHarnessConformance` | `credentials/src/harness-conformance.ts`        |    9 | 170 | credentials                                                     | `CredentialsHarnessProtocol`                  |                                    2 (8 / 1)                                    |
| `runExecutorConformance`           | `spec-conformance/src/executor.ts`              |   28 | 840 | app, model-executor, 5 model adapters                           | `LanguageModelExecutor`                       |                                   2 (16 / 12)                                   |
| `runToolExecutorConformance`       | `spec-conformance/src/tool-executor.ts`         |   17 | 417 | tool-executor                                                   | `ToolExecutorProtocol`                        |                                   2 (13 / 4)                                    |
| `runRecoveryConformance`           | `spec-conformance/src/recovery.ts`              |    3 | 161 | 4 model adapters                                                | malformed-output recovery policy              |                                    2 (3 / 0)                                    |
| `runJournalConformance`            | `spec-conformance/src/journal.ts`               |   12 | 276 | runtime                                                         | `OperationJournal`                            |                                        3                                        |
| `runEventBusConformance`           | `spec-conformance/src/event-bus.ts`             |    6 |  94 | runtime                                                         | `EventBus`                                    |                                        3                                        |
| `runInboxConformance`              | `spec-conformance/src/inbox.ts`                 |    9 | 168 | runtime                                                         | `MessageInbox`                                |                                        3                                        |
| `runCompilerConformance`           | `spec-conformance/src/compiler.ts`              |   12 | 272 | compiler-react                                                  | `CompilerProtocol` (mount/rerender/unmount)   |                                        3                                        |
| `runLoopExecutorConformance`       | `spec-conformance/src/loop-executor.ts`         |    5 | 350 | loop-executor                                                   | `LoopExecutorProtocol`                        |                                        3                                        |
| `runDataBridgeConformance`         | `spec-conformance/src/data-bridge.ts`           |   11 | 133 | compiler-react                                                  | `DataBridge`                                  |                                        3                                        |
| `runLoopBridgeConformance`         | `spec-conformance/src/loop-bridge.ts`           |    4 |  38 | compiler-react                                                  | `LoopBridge`                                  |                                        3                                        |
| `runHarnessSlotConformance`        | `spec-conformance/src/harness-slot.ts`          |   14 | 250 | **none**                                                        | harness slot                                  |                                  3 (no caller)                                  |
| `runHarnessConformance`            | `spec-conformance/src/harness.ts`               |    0 |  54 | **none**                                                        | base harness                                  |                                    3 (empty)                                    |
| `runRendererConformance`           | `spec-conformance/src/renderer.ts`              |    0 |  21 | **none**                                                        | renderer                                      |                                    3 (empty)                                    |

| Tier | Suites |                                  `it` |   LOC |
| ---- | -----: | ------------------------------------: | ----: |
| 1    |     23 |                                   242 | 5,639 |
| 2    |     13 | 240 (≈166 user-visible, ≈74 internal) | 5,441 |
| 3    |     10 |                                    73 | 1,656 |

**How tier 2 was split.**

- **User-visible.** The behaviour is observable through a public verb: a tool handler's `ctx` slot,
  a React hook, a client handle, the `knob_set` tool, `session.send`/`end`, a wire payload, model
  hooks, or what reaches the provider.
- **Internal.** These test the mechanism behind that behaviour:
  - checkpoint `persist`/`hydrate`/`branch`/`dropScope`;
  - `CheckpointCapable` detection;
  - snapshot reference identity (a React-binding detail);
  - projection rewrites;
  - execution cursors;
  - the `fx` composable twin;
  - the `OperationCtx` trunk;
  - `BaseHarness` id/address conventions;
  - executor `run`/`normalize`/`executeStream` shape and bus envelopes;
  - Effect-typed task work.

`runSessionConformance` is the known mixed case. Its tests split as follows:

| Line | Test                                                          | Class                      |
| ---: | ------------------------------------------------------------- | -------------------------- |
|  361 | returns a handle whose .result resolves to a SendResult       | user-visible               |
|  378 | populates response from assistant text blocks                 | user-visible               |
|  395 | snapshot() is the flush barrier: it resolves with no payload  | internal (checkpoint)      |
|  407 | genesis fans hydrate out over every CheckpointCapable bridge  | internal                   |
|  421 | snapshot() fans persist out, carrying the session scope       | internal                   |
|  433 | restore() fans hydrate out again, once per call               | internal                   |
|  447 | a rejected persist propagates out of snapshot()               | internal                   |
|  463 | appendEntry reports one appended id per entry                 | internal (loop write-back) |
|  477 | applyExecutorResult reports one appended id                   | internal                   |
|  496 | applyToolResults reports one appended id per result           | internal                   |
|  528 | end is idempotent                                             | user-visible               |
|  537 | send after end rejects with SessionClosedError                | user-visible               |
|  550 | notifyLifecycle returns a TickEndForwardDecision or undefined | internal                   |
|  570 | handle exposes events() and .result                           | user-visible               |

The other tier-2 suites split as follows:

- **knobs:**
  - User-visible: get/has, set/subscribe, the positional call form, `register` defaults and
    re-register, and `dispatch` validation.
  - Internal: 2 list-identity tests, 6 checkpoint tests and 4 branch tests.
- **state:**
  - User-visible: the sync, set/subscribe, delete, update, positional and seed tests.
  - Internal: 7 checkpoint tests and 4 branch tests.
- **timeline:**
  - User-visible: read/history/subscribe, append, compact, genesis hydrators (the hydrators are
    exported from `agentick/stores`), and turn-outcome records.
  - Internal: snapshot identity, replace/reset projection, 7 checkpoint tests, `trailingInput`,
    4 `executionCursor` tests and identity.
- **tasks:** the 4 Effect-typed-work tests are internal.
- **skills:** the 2 list-identity tests are internal.
- **completions:** the `OperationCtx` trunk test and the `fx.resolve` twin are internal.
- **credentials harness:** "exposes id + address with the BaseHarness convention" is internal.
- **executor:**
  - User-visible: the media pass-through (5), sampling and `providerOptions` projection (2), the
    `model:generate` hooks and guards (6) and provider error classification (3).
  - Internal: project/normalize/run/abort/stream shape and bus envelopes (12).
- **tool-executor:**
  - Internal: the protocol-level register, JSON firewall and abort-unknown tests.
  - User-visible: everything else (exposure doors, validation, handler errors, result
    normalization).

**Beyond the conformance suites.**

- **Compiler parity: tier 1.**
  - `packages/agentick/src/__tests__/{jsx,blocks,markup,observers,decisions}-parity.spec.ts`, with
    17 tests and fixtures in `__tests__/parity/`.
  - All of them build through `createApp` from `agentick`/`agentick/react` with `scriptedAdapter`
    from `agentick/testing`, and compare provider requests.
  - Their only non-entry imports are type-only (`ReconcileDiagnostic`, `AgentNodes` from
    `@agentick/spec`).
  - Other "parity" files measure telemetry parity inside one package
    (`compiler`, `loop-executor`, `model-executor`). Those are tier 3.
- **Metapackage tests: tier 1.**
  - `packages/agentick/src/__tests__/` has 66 tests in 15 files, parity included.
  - `augmentation`, `entries`, `surface`, `no-react`, `jsx-runtime`, `wire-augmentation-order` and
    `l17` are entry-surface and typing tests.
- **End-to-end through `createApp`: mostly implementation-coupled.**
  - 167 spec files call `createApp(` and hold 990 tests.
  - 9 files (41 tests) import nothing but `agentick` entries. 8 are in `packages/agentick`; the
    ninth is `app/src/__tests__/app-events-close.spec.ts`.
  - 31 files (166 tests) import workspace packages but no substrate. These port by rewriting
    imports.
  - 127 files (783 tests) import substrate (`@agentick/runtime`, `model-executor`,
    `tool-executor`, `compiler/testing`).
  - The dominant coupling is model injection. `FakeLanguageModelExecutor` appears 440 times, and
    `modelExecutor:` is set in 153 spec files. These tests drive the app through the internal
    executor seam instead of the public `model: scriptedAdapter(...)`. The fix is mechanical, but
    until it is done they are tests of this implementation.
- **Public examples: tier 1, but not a test suite.**
  - `~/Documents/agentick-public/examples` has 14 examples in 132 files. `drive-a-session` has
    function, JSX and React triplets.
  - Their imports are the `agentick` entries plus optional packages (`@agentick/model-anthropic`,
    `mcp`, `sandbox*`, `skills`, `prompts`, `resources`, `connector`, `transport*`).
  - 37 files use `agentick/testing`'s scripted adapter, so they run offline. They carry no
    `*.spec`/`*.test` files. They certify by type-checking and running, not by assertions.

## 6. The north star

**What a rebuilt foundation must pass unchanged** (counts are textual `it` call sites):

| Body                                                  |     Tests | Notes                                                                                                                                                                                                                                           |
| ----------------------------------------------------- | --------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tier-1 conformance                                    |       242 | 187 portable as-is. The other 55 are three suites: `runMcpConformance` (29) and `runCodeConformance` (16) keep their assertions but need fixture rewiring, and `runClusterTransportConformance` (10) only survives if the event model survives. |
| Metapackage tests (incl. parity)                      |        66 | entry-surface, typing and three-compiler parity                                                                                                                                                                                                 |
| Public-only `createApp` e2e outside the metapackage   |         2 | `app-events-close`                                                                                                                                                                                                                              |
| **Subtotal, unchanged**                               |  **≈310** |                                                                                                                                                                                                                                                 |
| Tier-2 user-visible, rewritten against the public API |      ≈166 | Same assertions, driven through `ctx` slots, hooks, client handles, `session.send`                                                                                                                                                              |
| `createApp` e2e without substrate imports             |       166 | import rewrites only                                                                                                                                                                                                                            |
| `createApp` e2e with substrate imports                |       783 | port `modelExecutor: Fake…` to `model: scriptedAdapter(...)`. Each file needs a check for assertions on internal events.                                                                                                                        |
| Public examples                                       | 132 files | type-check + run                                                                                                                                                                                                                                |

**What it may ignore.**

- Tier-3 suites (73 tests, 1.7k LOC).
- The internal half of tier 2 (≈74 tests).
- The three caller-less or empty suites (`runHarnessSlotConformance`, `runHarnessConformance`,
  `runRendererConformance`).

**Spec lines that define the contract.** These are approximate, in lines including JSDoc.

| Body                                 |                        Lines | Basis                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------ | ---------------------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract a rebuild should keep       |                       ≈10.7k | Narrowed-APP declarations in `data/`, `wire/`, `client/`, `blocks/`, `decisions/`, `errors/` and `hooks/`, plus the leaf protocols (`elicit-api`, `paging`, `identity`, `render-context`, `agent-context`)                                                                                                                                                                                                                                                                                                 |
| Extension contract                   |                        ≈2.3k | The store protocols (`store`, `log-store`, `timeline-store`, `session-store`, `tasks-store`, `prompts-store`, `skills-store`, `resources-store`, `store-ctx`), `server/transport`, `client/transport`, `wire/extension`, `wire/registry`. `store-ctx` and `tasks-store` need their Effect types removed first.                                                                                                                                                                                             |
| Implementation-shaped protocol files | ≈12.7k (11.4k strict-public) | `session-harness`, `app-harness`, `gateway-harness`, `app-extension`, `hook-bridges`, `compiler`, `executor`, `tool-executor`, `loop-executor`, `journal`, `bus`, `inbox`, `event-log`, `escalation`, `promise-view`, `middleware`, `factory`, `command`, `channels`, `namespace-slots`, `session-paging`, `pending-request-store`, `gateway-index`, `async-stream`, and every `*-harness.ts`. A rebuild keeps the user-visible members of `Session`/`App`/`Gateway` and the `ctx` slots, not these files. |
| Remainder                            |                        ≈6.8k | Mostly `errors/` and `data/` declarations that are narrowed EXTENSION or INTERNAL, plus `guards/`                                                                                                                                                                                                                                                                                                                                                                                                          |

The rows are summed from `spec-decls-narrow.json` by file. The contract row assumes that the
narrowed-APP declarations in the data directories are user-facing, and some of them are reached
only through the implementation channels. Confidence is **moderate**.

**Verdict.**

- The conformance suites are a usable north star once they are split: 242 tier-1 tests plus ≈166
  rewritten tier-2 tests.
- The spec package is not usable as it stands. It is the current implementation's type layer, and
  the public API types point into it through at least 12 channels.
- A rebuild "with the same user-facing API" must first decide whether that API includes those
  channels. The cases are:
  - `Session` as `SessionHarnessProtocol` with the loop write-back verbs;
  - `createApp({ journal, bus, inbox, loop, toolExecutor, modelExecutor, compiler, cluster })`;
  - `AppSubstrate`;
  - `ctx.resource.fx`;
  - the browser `CreateSessionInput` carrying the bus.
- If the API includes them, the spec is the north star and the rebuild is a port. If it does not,
  three steps come before any rebuild:
  1. Define a public spec: the APP and EXTENSION contract rows above.
  2. Make the public types point only at it.
  3. Re-tier the suites.

## 7. Caveats of the method

- **Over-reach by design.** A declaration counts as reached if any public type mentions it,
  including through an optional field that no user sets. Reachability cannot tell "can appear"
  apart from "is meant to be used". The cut analysis (3.2) and the narrowed lens are the
  correction, and the narrowed lens rests on my choice of 12 cuts.
- **Under-reach.**
  - Thrown errors are not typed in TypeScript. An error class that is only thrown and never
    typed reads INTERNAL even when users catch it; `errors/` shows 1.7k INTERNAL lines.
    Effect error channels are typed, which pulls their errors in.
  - Runtime-only behaviour (what the wire emits, what reaches the provider) is invisible to a
    type walk. Section 5's tests cover that.
- **Inferred types.**
  - Unannotated signatures are walked through the checker to a depth of 12.
  - Anonymous object types are walked property by property, which can miss a named type that only
    an anonymous type's call signature references.
  - Function bodies are never walked. A type used only inside an implementation correctly stays
    unreached.
- **Augmentations are global.** The program includes all 33 augmentation files, so `HookBridges`,
  `NamespaceSlots`, `SessionHarnessProtocol` and `Agentick.*` are walked fully merged. A user who
  installs only some extensions sees fewer slots.
- **Declaration granularity.**
  - One top-level statement is one unit. A public interface with one internal member counts
    entirely as public; `SessionHarnessProtocol` is exactly this.
  - Line counts include leading JSDoc. Code-line counts are given beside them.
- **Test counts are textual.**
  - `it(...)` call sites only. Parametrized tests (`${tag}` in the errors and executor suites,
    `describe.each`) expand at run time.
  - The user-visible/internal split within tier 2 is my reading of each test name against the
    public verbs. It is not mechanical. Confidence is **moderate**.
- **E2E classification is by import specifier.** A file that imports only `agentick` can still
  assert on internal event names. A file that imports `@agentick/spec` only for types is
  counted as non-public.
- **Shared, dirty checkout.** The tree had uncommitted changes in compiler, knobs, state, runtime
  and spec at measurement time. The numbers describe that working tree, not a commit.

## 8. Scripts

All scripts are throwaway and live in
`/private/tmp/claude-501/-Users-ryan-Documents-agentick/8f9bb505-dd00-4499-8cb7-6cf2f3d05e09/scratchpad/north-star/`.
That directory is session scratch, so copy the scripts out to keep them.

- `reach.mjs` runs the reachability walk, both lenses and the cut analysis. It writes
  `spec-decls.json`, `spec-decls-narrow.json`, `by-file.json`, `protocol-core.json` and
  `missing-roots.json`. Set `TRACE2=` or `TRACE3=` to print root paths for named types.
- `leak.mjs` scans protocol files for Effect, `PromiseView` and journal lines. It writes
  `protocol-table.json`.
- `conf.mjs` inventories the conformance suites (tests, LOC, callers). It writes
  `conformance.json`.
- `tiers.mjs` aggregates the suites by tier.
- `e2e.mjs` classifies the `createApp` spec files by import. It writes `e2e.json`.

Run with `node <script>`. Each finishes in about 3 s. TypeScript is loaded from
`node_modules/.pnpm/typescript@5.9.3`. Four extension roots I guessed do not exist and were
skipped: `SandboxProvider`, `ResourceMount` and `ConnectorProtocol` as spec exports, and
`createLanguageModelAdapter`.
