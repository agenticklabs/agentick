# Spec: the render rule and the function compiler (wave 2b)

Covers A-18, A-21, D-07, D-16, D-17, D-18 and L5/L20 (`research/authoring.md`). The decisions Ryan made on 2026-09-28 are inputs here and are not reopened: the rule, the function compiler as the base compiler, node builders as package-owned primitives, the metapackage split, A-18's removal of default projections, and no interop in v1.

## 0. What the code does today

1. **Content arrives uninvited.** `compiler-react/src/harness/compiler-harness.ts:709-716` passes four lazy default projections to `collect`: `tools` (from `@agentick/compiler`), and `timeline`, `resources` and `mcpServerInfo` (from `compiler-react/src/harness/default-projections.ts`, 414 LOC, which reads `bridges.timeline`, `bridges.resources` and `bridges.mcp` by duck typing). `collect` runs each default whose key no `<project>` claimed and appends the result _after_ the tree-order stream (`compiler/src/collect/collect.ts:555-574`). A tree with no `<Timeline>` still sends the conversation; a registered resource catalog lands after it.
2. **Two surfacing components live in the wrong package.** `<Resources>` and `<McpServers>` are in `compiler-react/src/react/components/surfacing.tsx` and share text builders with the defaults. `<Knobs>` (in `knobs/src/react/knobs.tsx:342-350`) renders a plain `<Section id="knobs">` with no placement key, so nothing can tell whether knobs were placed.
3. **Positional render props.** `<Timeline>` children are `(entries, budget, seqs)` (`timeline/src/react/timeline.tsx:70-75`); `<Resources>` is `(catalog)`, `<McpServers>` is `(servers)`, `<Knobs>` is `(groups)`.
4. **Narration is on by default.** `session/src/harness.ts:1228` (`options.narrate ?? true`) and `model/src/canonical-projection.ts:474` (`narrate = true`) inject `_summary` into every model-facing tool schema.
5. **Roots are `unknown`.** `app/src/create-app.ts:86`, `app/src/react.ts:40`, `AppHarnessOptions.rootElement` (`app/src/harness.ts:365`), `agents` (`:718`), `CreateSessionInput.rootElement` (`spec/src/protocol/app-harness.ts:159`), `CreateAppInput.rootElement` (`spec/src/protocol/gateway-harness.ts:102`), `SpawnInput.agent` (`spec/src/protocol/session-harness.ts:1352`), eval's `DefaultAppOverrides.rootElement` (`eval/src/types.ts:30`). `createApp(Agent)` typechecks (L5). The base `createApp` requires `compiler` (`app/src/harness.ts:482`); there is no compiler without React.
6. **The React compiler owns the whole compile pipeline.** Mount bookkeeping, the op plumbing, `collect`, the formatter pass, `renderToString` and the formatter-resolution helpers are all in `compiler-react/src/harness/compiler-harness.ts` (1,113 LOC). `compiler-react/src/template.ts:307` has a second copy of `applyFormatters`. A second compiler would copy ~500 lines.
7. **Render diagnostics are logged quietly and repeatedly.** `loop-executor/src/harness.ts:1072-1077` logs `error` at `warning` and everything else at `debug`, every tick (`TODO(render-diagnostics-dedup)` at `:1164`). Nothing writes to the console.

## 1. Usage (the docs as they'll read)

### 1.1 Hello world

> **React**
>
> ```tsx
> import { createApp, System, Timeline } from "agentick/react";
> import { openai } from "@agentick/model-openai";
>
> function Agent() {
>   return (
>     <>
>       <System>You are a travel assistant.</System>
>       <Timeline />
>     </>
>   );
> }
>
> const app = await createApp(<Agent />, {
>   model: openai("gpt-4o-mini"),
> });
> ```
>
> **Without JSX**
>
> ```ts
> import { createApp, system, timeline } from "agentick";
> import { openai } from "@agentick/model-openai";
>
> const app = await createApp(() => [system("You are a travel assistant."), timeline()], {
>   model: openai("gpt-4o-mini"),
> });
> ```
>
> **Only what you declare reaches the model.** Capabilities (the model, tools, generation settings, a sandbox) can be declared anywhere: in `createApp`, in `createSession`, or in the root. Content (instructions, the conversation, the resource catalog, MCP server notes, the knobs section) reaches the model only where you place it, in the order you place it. `timeline()` / `<Timeline />` is what puts the conversation in the request. Leave it out and the model sees no history, and the session log says so.

### 1.2 A reactive function root

> The root runs before every model call, the way a component renders. `ctx` carries what the React hooks read.
>
> ```ts
> import { createApp, system, knobs, timeline } from "agentick";
>
> const app = await createApp(
>   (ctx) => {
>     const verbose = ctx.knob("verbose", false, {
>       description: "Explain each step instead of answering in one line",
>     });
>     return [
>       system(verbose ? "Explain each step." : "Answer in one sentence."),
>       knobs(),
>       timeline(),
>     ];
>   },
>   {
>     model,
>   },
> );
> ```
>
> `ctx.knob` registers the knob the first time it runs and returns its current value. `knobs()` places the knobs section and gives the model `knob_set`. When the model (or your code, through `session.knobs`) sets `verbose`, the next step renders with the new value.
>
> The root may be `async`: `await` what the step needs before returning nodes. There is no `useData`.
>
> | React hook                                        | Function root                                  |
> | ------------------------------------------------- | ---------------------------------------------- |
> | `useKnob`                                         | `ctx.knob(id, initial, options)`               |
> | `useSessionState`                                 | `ctx.state(key, initial)`                      |
> | `useContextInfo`                                  | `ctx.contextInfo`                              |
> | `useActiveModel`                                  | `ctx.model`                                    |
> | `useSessionInfo`                                  | `ctx.session`                                  |
> | `useResponseFormat`                               | `ctx.responseFormat`                           |
> | `useData`                                         | `await` inside the root                        |
> | `useBridges`                                      | `ctx.bridges`                                  |
> | `useOn*`, `useGuardToolDispatch`, `useTransform*` | `hook` / `guard` / `use` on the app or session |

### 1.3 Placing the conversation with a render callback

> ```ts
> timeline({
>   maxTokens: 50_000,
>   render: ({ entries, budget }) => [
>     budget?.isCompacted
>       ? section(
>           {
>             id: "evicted",
>             title: "Earlier conversation",
>           },
>           `${budget.evictedCount} earlier messages were dropped to fit the budget.`,
>         )
>       : null,
>     entries.map((entry) => messages(entry)),
>   ],
> });
> ```
>
> ```tsx
> <Timeline maxTokens={50_000}>
>   {({ entries, budget }) => (
>     <>
>       {budget?.isCompacted ? (
>         <Section id="evicted" title="Earlier conversation">
>           {budget.evictedCount} earlier messages were dropped to fit the budget.
>         </Section>
>       ) : null}
>       {entries.map((entry) => (
>         <Message key={entry.message.id} {...entry.message} />
>       ))}
>     </>
>   )}
> </Timeline>
> ```
>
> `timeline()` filters (`roles`, `filter`, `window`), applies the token budget, and places what's left at that position. `render` receives one object, `{ entries, budget, seqs }`, and returns what goes there. Omit it and each kept entry becomes one message. Stored entries rendered anywhere else are not the conversation: place them through `timeline({ render })`.
>
> You can place the timeline more than once, for example split by `filter`. An entry placed twice is dropped the second time and logged (`DUPLICATE_PLACEMENT`).
>
> `createApp({ timeline: defineTimeline({ store, compact }) })` configures where the conversation is stored and how it compacts. It does not place it.

### 1.4 The unplaced-content diagnostic

> A session that has content nothing places logs a warning on its first step and not again:
>
> ```
> warning compiler UNPLACED_CONTENT
>   14 conversation entries, but nothing places the timeline, so the model sees none of them.
>   Place it: timeline() in a function root, <Timeline /> in React.
>   { key: "timeline", count: 14 }
> ```
>
> The same code fires for a registered knob (`knob "verbose" is registered but not placed…`), a registered resource catalog, and connected MCP servers. To keep something out of the request on purpose, place it and render nothing: `resources({ render: () => null })`, `<Resources>{() => null}</Resources>`.

### 1.5 Delegated agents

> ```ts
> import { createApp, delegationHandlers, delegationTools, system, timeline } from "agentick";
>
> const extractor = () => [
>   system("Extract every date and amount from the task. Reply as JSON."),
>   timeline(),
> ];
>
> const app = await createApp(
>   () => [system("You are a bookkeeping assistant. Delegate extraction."), timeline()],
>   {
>     model,
>     tools: delegationTools,
>     toolHandlers: delegationHandlers,
>     agents: {
>       extractor,
>     },
>   },
> );
> ```
>
> ```tsx
> const app = await createApp(<Bookkeeper />, {
>   model,
>   tools: delegationTools,
>   toolHandlers: delegationHandlers,
>   agents: {
>     extractor: <Extractor />,
>   },
> });
> ```
>
> A delegated agent receives its task as a user message, so it needs its own `timeline()` / `<Timeline />`. An app has one compiler, so its `agents` are the same kind of root as the app's own: functions under `agentick`, elements under `agentick/react`.

## 2. The rule

**Only what is declared reaches the model.** Two kinds of declaration:

- **Capability.** Declared anywhere (app config, session config, send, or the root). No position. Merged by the existing precedence (tree > send > session > app).
- **Content.** Reaches the model only where the root places it, in tree order. Config never places content.

Anything registered and not placed produces `UNPLACED_CONTENT`. Nothing adds content implicitly.

### 2.1 Classification of every current IR contributor

| Collect fragment / contributor                          | Kind       | Notes                                                                                                     |
| ------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------- |
| `tool-declaration` (`<tool>`, `tool()`)                 | capability | surfaces straight from sources; the `tools` default projection is deleted as a mechanism, not a behaviour |
| `provider-tool-declaration` (`<ProviderTool>`)          | capability |                                                                                                           |
| `model-declaration` (`<Model>`)                         | capability |                                                                                                           |
| `spec-config`, `provider-options` (generation settings) | capability |                                                                                                           |
| `output-declaration` (`<Output>`)                       | capability |                                                                                                           |
| `mcp-declaration` (`<mcp>`)                             | capability |                                                                                                           |
| `resource-declaration` (`<Resource>`)                   | capability | registration; the catalog it feeds is content                                                             |
| `context-entry` (`<Message>`, `system()`, `messages()`) | content    | placed by position                                                                                        |
| `section-content` (`<Section>`, `section()`)            | content    | placed by position                                                                                        |
| `free-root-content`, `content-block` at root            | content    | placed by position (unchanged)                                                                            |
| `projection-override` → renamed `placement`             | content    | the claim for a framework content source                                                                  |
| `diagnostic`, `metadata`                                | neither    |                                                                                                           |

Framework content sources (the only four; verified by grepping `sectionBlock(`, `projectionKey` and `role: "grounding"` outside the compiler packages):

| Source             | Placement key                               | Builder / component                        | Owning package        | Registered when                               |
| ------------------ | ------------------------------------------- | ------------------------------------------ | --------------------- | --------------------------------------------- |
| conversation       | `timeline`                                  | `timeline()` / `<Timeline>`                | `@agentick/timeline`  | ≥ 1 message entry with `visibility !== "log"` |
| resource catalog   | `resources`                                 | `resources()` / `<Resources>`              | `@agentick/resources` | ≥ 1 resource or template in the snapshot      |
| MCP server summary | `mcpServers` (renamed from `mcpServerInfo`) | `mcpServers()` / `<McpServers>`            | `@agentick/mcp`       | ≥ 1 connected server                          |
| knobs section      | `knobs`                                     | `knobs()` / `<Knobs>` / `<Knobs.Controls>` | `@agentick/knobs`     | ≥ 1 non-inline knob                           |

Framework tools a capability brings (`resource_*`, `skill_*`, `task_*`, delegation) stay capabilities, registered by their extension through `installer.registerExtensionTool`. `knob_set` rides the `knobs` placement in v1, as it does today (Q3).

### 2.2 Out of scope, stated

- No pure-config app: a root is always required. No `context:` option. Both deferred by Ryan.
- No interop: node builders are not JSX children (`{timeline()}` inside JSX is not supported), and React elements are not function-root nodes. An app has one compiler.
- Function-root builders that come later: `model()`, `gate()`, `output()`, `providerTool()`, `sandbox()`, formatter scopes, and content blocks (`code`, `json`, `image`, headings). In v1 a function root declares those through config, or uses strings.
- No lifecycle hooks in function roots. `hook`/`guard`/`use` at app or session level cover them.

## 3. The function compiler

### 3.1 Home

`@agentick/compiler`, under `src/function/`. It needs only what that package already depends on (`spec`, `runtime`, `formatters`, `utils`). A separate package would add a manifest and a node to the graph for ~350 LOC. `@agentick/app` adds `@agentick/compiler` to `dependencies` (app → compiler points rootward; allowed).

### 3.2 Shared pipeline: `BaseCompilerHarness`

Extract from `compiler-react/src/harness/compiler-harness.ts` into `compiler/src/harness/base-compiler-harness.ts` (name follows `BaseHarness`):

- op plumbing for `mount`, `rerender`, `renderTree` (+ `.fx`), `renderToString`, `unmount`, `handleMessage`; mount map; `mountGen`; `NotMounted` / `AlreadyMounted` / `RenderFailed` wrapping;
- `compileHostTree(state, roots, diagnostics, pinned?)`: `collect` → unplaced check (§5.2) → `applyFormatters` → diagnostic mapping;
- `renderToStringBody`, `resolveFormatterFromMap`, `unresolvedFormatterDiagnostic`, `mimeForFormatter`. `compiler-react/src/template.ts` calls the exported `applyFormatters` instead of its copy.

Abstract members a compiler implements:

```ts
protected abstract createMount(input: MountInput, rootScope: HostScope): M;
protected abstract renderHost(
  state: M,
  input: RenderTreeInput,
): Promise<{
  readonly roots: readonly HostInstance[];
  readonly diagnostics: readonly ReconcileDiagnostic[];
  readonly iterations: number;
}>;
protected abstract replaceRoot(state: M, root: unknown): void;
protected abstract release(state: M): void;
```

`CompilerHarness` (React) keeps render-until-stable, the fiber root, the four context providers, error-boundary and Suspense diagnostics, `dispatchLifecycle` and `collectTreeInterceptors`. The class keeps its name (98 files reference it); `ReactCompilerHarness` rides the #243 XHarness sweep.

### 3.3 `FunctionCompilerHarness`

```ts
export function functionCompiler(options?: FunctionCompilerOptions): CompilerFactory<AgentFn>;

export interface FunctionCompilerOptions {
  readonly formatters?: ReadonlyMap<string, DefinedFormatter>;
  readonly defaultFormatterId?: string;
  readonly registry?: ContributorRegistry;
}
```

- **mount.** `typeof input.element !== "function"` throws `UnsupportedRoot` (new `ReconcileError` subtype in spec) with a message naming the fix: a React element → "import createApp from `agentick/react`". State: root fn, bridges, `rootScope`, `props = input.rootInput ?? {}`, `positions: Map<string, Position>`.
- **renderTree.** Per call: build `ctx` (§3.4), `await root(ctx)`, materialize (§3.5), then `compileHostTree`. A throw from the root or a builder becomes `RenderFailed({ cause })`. `iterations: 1`. After a successful compile, commit positions: run pending `onCommitOnce` attachments, release keys absent from this render.
- **Re-run semantics.** The loop calls `renderTree` before every model call, again when the render's tool set changed (`loop-executor/src/harness.ts` `renderSynced`), and once more when `model:resolve` answers a different model than the render assumed (wave 2). Each call re-runs the root with a fresh `ctx`; `ctx.model` is the model that render is for. Nothing in the function compiler is specific to those re-renders.
- **rerender(input)** replaces the root fn. **unmount** releases every position.
- Does not implement `LifecycleProjectionTarget` or `TreeInterceptionSource`; the session's feature detection skips it.

### 3.4 `ctx`

`AgentContext<P>` is declared in `@agentick/spec` (`protocol/agent-context.ts`) so builders in any package can type against it without depending on a compiler:

```ts
export interface AgentContext<P = unknown> {
  readonly props: P;
  readonly session: SessionBridge;
  readonly model: RenderContext["activeModel"];
  readonly contextInfo: RenderContext["contextInfo"];
  readonly responseFormat: RenderContext["responseFormat"];
  readonly tools: readonly ToolInfo[];
  readonly bridges: HookBridges;
}

export interface AgentContextContributor {
  agentContext(): object;
}
export function isAgentContextContributor(bridge: unknown): bridge is AgentContextContributor;
```

The core fields come from `RenderTreeInput.renderContext` (the same object the React hooks read through `RenderContextContext`) and `bridges.session`. Package members are contributed the way checkpointing works (`isCheckpointCapable`, `spec/src/protocol/hook-bridges.ts:91`): the compiler iterates `Object.values(bridges)`, calls `agentContext()` on each contributor once per render, and merges the results. A key two contributors both define throws at mount. The type side is module augmentation of `AgentContext` by the owning package.

v1 contributors:

| Member                            | Package | Semantics (matches the hook)                                                                                                                                                                          |
| --------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.knob(id, initial, options?)` | `knobs` | registers when `!knobs.has(id)` (fire-and-forget, as `useKnob`'s effect), returns `knobs.get(id) ?? initial`. `options` is `UseKnobOptions` minus `momentary` (needs a lifecycle hook; TODO in code). |
| `ctx.state(key, initial)`         | `state` | seeds when `!state.has(key)`, returns the value, as `useSessionState`. Read-only; writes go through tools or `session.state`.                                                                         |

### 3.5 Nodes and materialization

`@agentick/spec` `data/agent-node.ts`:

```ts
export type AgentFn<P = unknown> = (ctx: AgentContext<P>) => AgentNodes | Promise<AgentNodes>;

export type AgentNodes =
  | AgentNode
  | string
  | number
  | null
  | undefined
  | false
  | readonly AgentNodes[];

export type AgentNode = AgentElement | AgentDeferred;

export interface AgentElement {
  readonly [AGENT_NODE]: "element";
  readonly type: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children: readonly AgentNodes[];
}

export interface AgentDeferred {
  readonly [AGENT_NODE]: "deferred";
  readonly key?: string;
  resolve(ctx: AgentContext, position: NodePosition): AgentNodes;
}

export interface NodePosition {
  keep<T>(create: () => T): T;
  onCommitOnce(attach: () => Unsubscribe): void;
}

export function element(
  type: string,
  props: Readonly<Record<string, unknown>>,
  ...children: AgentNodes[]
): AgentElement;
export function deferred(resolve: AgentDeferred["resolve"], key?: string): AgentDeferred;
export function isAgentNode(value: unknown): value is AgentNode;
```

- `type` is a contributor intrinsic (`message`, `section`, `project`, `tool`, …), the same strings the React components lower to. Both compilers feed the same host-tree shape to the same `collect`, so equal trees produce equal IR by construction.
- Materialize: flatten arrays, drop `null`/`undefined`/`false`, strings and numbers become `createTextInstance`, elements become `createElementInstance(type, props, rootScope, { idPrefix: mountId })` with children appended, deferred nodes resolve with the same `ctx` and are materialized in place.
- `NodePosition` is keyed by the deferred node's `key` (function roots have no stable tree positions). `keep` returns the value retained for that key in this mount, created on first use. `onCommitOnce` runs after the first render that contains the key commits; its `Unsubscribe` runs when a later render doesn't contain the key, or at unmount. A deferred node without a key that touches `position` throws. This is the `position.keep` / `position.onCommitOnce` shape `tool-shape.md` §1 sketched.
- Any other value (a React element, a plain object) becomes an `INVALID_NODE` error diagnostic and is dropped. A React element (`$$typeof` is `Symbol.for("react.transitional.element")` or `Symbol.for("react.element")`) gets the message "a React element in a function root; use `agentick/react`".

## 4. Node builders

### 4.1 By package

| Builder                         | Package               | Produces                                                                                                                                              | React counterpart                                   |
| ------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `system(...children)`           | `@agentick/compiler`  | `message[role=system]`                                                                                                                                | `<System>`                                          |
| `user(...children)`             | `@agentick/compiler`  | `message[role=user]`                                                                                                                                  | `<User>`                                            |
| `assistant(...children)`        | `@agentick/compiler`  | `message[role=assistant]`                                                                                                                             | `<Assistant>`                                       |
| `grounding(...children)`        | `@agentick/compiler`  | `message[role=grounding]`                                                                                                                             | `<Grounding>`                                       |
| `messages(input)`               | `@agentick/compiler`  | one `message` per message-kind `TimelineEntry` (props = `entry.message`) or spec `Message`; other kinds skipped                                       | `<Message {...entry.message}>`                      |
| `section(options, ...children)` | `@agentick/compiler`  | `section[id,title,role]`                                                                                                                              | `<Section>`                                         |
| `tool(definition, options?)`    | `@agentick/tool`      | deferred, key `tool:${name}`: `position.keep(mountTool)`, `mount.update(...)` → `tool` element; `onCommitOnce(() => mount.attach(ctx.bridges.tools))` | `createTool` value as a component                   |
| `timeline(options?)`            | `@agentick/timeline`  | deferred: `placeTimeline(ctx.bridges.timeline.read(), options)` → `project[projectionKey=timeline]` > `render(...)` or one `message` per kept entry   | `<Timeline>`                                        |
| `resources(options?)`           | `@agentick/resources` | deferred: `project[projectionKey=resources]` > `section[id=resources-catalog,title]` > catalog text or `render(...)`                                  | `<Resources>`                                       |
| `knobs(options?)`               | `@agentick/knobs`     | deferred: `tool(knobSet, { use })` + `project[projectionKey=knobs]` > `section[id=knobs,title=Knobs]` > knobs text or `render(...)`                   | `<Knobs>`                                           |
| `mcpServers(options?)`          | `@agentick/mcp`       | deferred: `project[projectionKey=mcpServers]` > `section[id=mcp-server-info,title]` > summary text or `render(...)`                                   | `<McpServers>` (`@agentick/mcp/react`, new subpath) |

Options, one object each; render callbacks take one named object:

```ts
interface TimelineOptions {
  readonly roles?: readonly string[];
  readonly filter?: (entry: MessageTimelineEntry) => boolean;
  readonly window?: number; // newest N message entries; renames `limit` (Q2)
  readonly maxTokens?: number;
  readonly strategy?: CompactionStrategy;
  readonly headroom?: number;
  readonly preserveRoles?: readonly string[];
  readonly guidance?: string;
  readonly render?: (placed: {
    readonly entries: readonly MessageTimelineEntry[];
    readonly budget: TokenBudgetInfo | null;
    readonly seqs: ReadonlyMap<TimelineEntry, number>;
  }) => AgentNodes;
}

interface ResourcesOptions {
  readonly title?: string;
  readonly render?: (placed: {
    readonly catalog: string | undefined;
    readonly resources: readonly CatalogEntry[];
  }) => AgentNodes;
}

interface KnobsOptions {
  readonly render?: (placed: { readonly groups: readonly KnobGroup[] }) => AgentNodes;
}

interface McpServersOptions {
  readonly title?: string;
  readonly render?: (placed: { readonly servers: readonly McpServerInfoView[] }) => AgentNodes;
}
```

`seqs` stays (Knowify's ernesto-v2 timeline reads it). `onEvict` stays a `<Timeline>`-only prop in v1: a function root re-runs per step and has no effect phase; TODO in `timeline-node.ts`.

### 4.2 One core, two wrappers

Each package splits its logic into a compiler-free core that both the builder and the React component call:

| Package     | Core (new home)                                                                                                                                                               | Builder file                          | React wrapper                                                                                                                   |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `timeline`  | `src/placement.ts`: `placeTimeline(snapshot, options)` → `{ kept, evicted, budget, seqs }` (filters, window, `compactEntries`); `src/token-budget.ts` moved from `src/react/` | `src/timeline-node.ts`                | `src/react/timeline.tsx` calls `placeTimeline` inside `useMemo`                                                                 |
| `resources` | `src/catalog.ts`: `resourcesCatalog(snapshot)` → `{ catalog, resources }` (moved `resourcesCatalogText`, `gloss`, `groupByPrefix`, `formatCatalogLine`)                       | `src/resources-node.ts`               | `src/react/resources.tsx` (moved from compiler-react)                                                                           |
| `mcp`       | `src/integration/server-summary.ts`: `mcpServersText(infos)`, `mcpServerLine(info)` (moved)                                                                                   | `src/integration/mcp-servers-node.ts` | `src/react/mcp-servers.tsx`: `<McpServers>`, `<McpServerLine>` (moved)                                                          |
| `knobs`     | `src/section.ts`: `buildGroups`, `formatKnobsForModel`, `knobSetTool` as a `defineTool` whose handler takes `use.knobs` (moved from `src/react/knobs.tsx`)                    | `src/knobs-node.ts`                   | `src/react/knobs.tsx` keeps `Knobs.Provider`/`Controls`; every section it renders sits inside `<Project projectionKey="knobs">` |

Each builder and its component emit the same intrinsic tree; test 1 (§9) holds them to it.

## 5. Enforcement

### 5.1 Removed

- `compiler-react/src/harness/default-projections.ts` and `compiler-react/src/react/components/surfacing.tsx`; their exports leave `compiler-react/src/index.ts`.
- `compiler/src/collect/projection.ts` (`DefaultProjection`, `ProjectionSources`, `ProjectionResult`, `builtInToolsProjection`, `builtInDefaultProjections`) and `CollectInput.defaults`. Tool sources become `declarations.tools` directly, tagged `authored:tools`. `SurfacingProvenance` loses `default:${string}`.
- `projection-override` fragment → `placement { key, entries }`.
- `Transcript` (an alias of `Timeline`, `timeline/src/react/transcript.ts`).
- Narration default: `session/src/harness.ts:1228` → `options.narrate ?? undefined` passed through; `model/src/canonical-projection.ts` `buildTools(tools, narrate?: boolean)` injects when `narrate === true && annotation !== false`, or `narrate === undefined && annotation === true`. So an app opts in with `narrate: true`, a tool or MCP server opts in with `narrate: true` while the app is silent, and `narrate: false` on the app wins. Doc comments in `app/src/harness.ts:698`, `session/src/harness.ts:441`, `mcp/src/integration/with-mcp.ts:398`, and `model/README.md:386` updated.

### 5.2 Detection (compiler-agnostic, in the shared path)

`@agentick/spec` `protocol/hook-bridges.ts`:

```ts
export interface PlacementSource {
  readonly placement: {
    readonly key: string;
    unplaced(): { readonly message: string; readonly count: number } | undefined;
  };
}
export function isPlacementSource(bridge: unknown): bridge is PlacementSource;
```

Implemented by `TimelineHarness`, `ResourcesHarness`, `KnobsHarness`, and the `{ client, clients }` bag `withMCP` publishes as `bridges.mcp`. `collect` returns `placed: ReadonlySet<string>`. `BaseCompilerHarness.compileHostTree` iterates the bridges and, for each source whose key isn't in `placed` and whose `unplaced()` is defined, adds:

| Code                  | Severity | Where                         | Message                                                                                                                                  |
| --------------------- | -------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `UNPLACED_CONTENT`    | warning  | `compileHostTree`             | the source's sentence + "Place it: `<builder>()` in a function root, `<Component />` in React."; metadata `{ key, count }`               |
| `DUPLICATE_PLACEMENT` | error    | `collect` fold                | "Entry `<id>` is placed twice under `<key>`; the second is dropped." Tracked per key by entry `id`; entries without an id aren't checked |
| `INVALID_NODE`        | error    | function compiler materialize | §3.5                                                                                                                                     |

A placement that renders nothing still counts as placed.

### 5.3 The log

`loop-executor/src/harness.ts:1072-1077`: map `error` → `error`, `warning` → `warning`, `info` → `debug`, and log each `(code, metadata.key ?? path)` once per mount (resolves `TODO(render-diagnostics-dedup)`). This makes every existing compiler warning (`SECTION_WITHOUT_SYSTEM`, `MID_STREAM_SYSTEM`, `formatter-unresolved`) visible at `warning` too. Whether it also reaches the console is Q1.

## 6. Every root-accepting API, both forms

`CompilerFactory` gains a phantom root type: `CompilerFactory<R = unknown>`. `functionCompiler(): CompilerFactory<AgentFn>`, `reactCompiler(): CompilerFactory<ReactElement>`. `AppHarness<P, R>` carries it. `rootElement` is renamed `root` everywhere (function roots aren't elements).

| API                                                  | `agentick` / base                                                                                                                                                     | `agentick/react` / `…/react`                                                                       |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `createApp(root, options?)`                          | `root: AgentFn<P>`; `compiler` defaults to `functionCompiler()`; an overload `createApp<R>(root: R, options & { compiler: CompilerFactory<R> })` for custom compilers | `root: ReactElement`; `compiler` defaults to `reactCompiler()`. `createApp(Agent)` is a type error |
| `run(root, options)`                                 | same as `createApp`                                                                                                                                                   | same as `createApp`                                                                                |
| `app.createSession({ root })`                        | `root?: R`                                                                                                                                                            | `root?: R`                                                                                         |
| `createApp({ agents })`                              | `Record<string, R>`                                                                                                                                                   | `Record<string, R>`                                                                                |
| `createGateway()` / `gateway.createApp(root, input)` | `Gateway<AgentFn>`, default `functionCompiler()`                                                                                                                      | `Gateway<ReactElement>`, default `reactCompiler()` (`gateway/src/react.ts`)                        |
| `session.spawn({ agent })` (`SpawnInput.agent`)      | `unknown` at the session protocol; the bound compiler's `mount` throws `UnsupportedRoot` (Q5)                                                                         | same                                                                                               |
| `ctx.delegation.spawn({ agent })`                    | a name string (unchanged)                                                                                                                                             | same                                                                                               |
| eval `DefaultAppOverrides.root`                      | `unknown` (renamed)                                                                                                                                                   | same                                                                                               |

The React compiler's `mount` also throws `UnsupportedRoot` for a non-element root, so `createApp(Agent as any)` fails loudly at runtime too.

## 7. Metapackage split

| Entry                  | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentick`             | `createApp`, `run`, `createGateway`, `AppHarness`, `functionCompiler`; `system`, `user`, `assistant`, `grounding`, `messages`, `section`, `tool`, `timeline`, `resources`, `knobs`; `defineTool`, `defineTimeline`, `compactEntries`, `gate`, `stopOnTools`, `createToolGroup`, `delegationTools`, `delegationHandlers`, `generate`, `generateObject`, `withRetry`, `withFallback`; types incl. `AgentFn`, `AgentContext`, `AgentNodes` |
| `agentick/react` (new) | React `createApp`, `run`, `createGateway`; `reactCompiler`; every component and hook `src/index.ts` exports today from `compiler-react`; `createTool`, `Tool`; `Timeline`, `Compaction`, `useTimeline`; `Knobs`, `useKnob`; `useSessionState`; `useGate`; `Resources`                                                                                                                                                                   |
| `agentick/server`      | transports and auth helpers only; `createGateway` moves to the two entries above (Q4)                                                                                                                                                                                                                                                                                                                                                   |

`mcpServers` / `<McpServers>` stay in `@agentick/mcp` and `@agentick/mcp/react`: MCP is an optional install. `react` becomes an optional peer (`peerDependenciesMeta`); the `agentick` root imports nothing from `react` or `compiler-react`. `metapackage.md` §2.3.1 is superseded by this table; coordinate with spec-meta.

## 8. Changes by package

LOC are estimates; "moved" lines are counted once, in the destination.

| Package          | Files                                                                                                                                                                                                                                                                                                                                                                                                                           | Source LOC                  | Test LOC                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec`           | new `data/agent-node.ts` (types, `element`, `deferred`, `isAgentNode`, `AGENT_NODE`); new `protocol/agent-context.ts` (`AgentContext`, `AgentContextContributor`); `protocol/hook-bridges.ts` (`PlacementSource`); `protocol/compiler.ts` (`CompilerFactory<R>`); errors (`UnsupportedRoot`); `data/rendered-tree.ts` (provenance); `protocol/app-harness.ts`, `gateway-harness.ts`, `session-harness.ts` (`root` rename, docs) | +210 / −15                  | +60                                                                                                                                                   |
| `compiler`       | new `harness/base-compiler-harness.ts` (moved from compiler-react); new `function/{function-compiler,materialize,agent-context}.ts`; new `nodes.ts`; new `placement.ts` (unplaced check); delete `collect/projection.ts`; `collect/collect.ts` (no defaults, `placement` fold, per-key duplicate check, `placed` set); `collect/contributors/project.ts`, `collect/fragments.ts`; `index.ts`; README                            | +560 new, +480 moved / −150 | +420                                                                                                                                                  |
| `compiler-react` | delete `harness/default-projections.ts`, `react/components/surfacing.tsx`; `harness/compiler-harness.ts` extends the base; `factory.ts` (`CompilerFactory<ReactElement>`, `UnsupportedRoot`); `template.ts` (shared `applyFormatters`); `index.ts`, `react/components/index.ts`; comments naming slots; README                                                                                                                  | −1,050 / +160               | delete `default-projections.spec.tsx` (145), rewrite `surfacing.spec.tsx`, move `explicit-surfacing.spec.tsx` to resources/mcp; +30 architecture test |
| `timeline`       | new `placement.ts`, `timeline-node.ts`; move `react/token-budget.ts` → `token-budget.ts`; `harness.ts` (`PlacementSource`); `react/timeline.tsx` (core + `{ entries, budget, seqs }` + `window`); delete `react/transcript.ts`; `index.ts`, `react/index.ts`; README                                                                                                                                                            | +150 / −100                 | `integration-with-compiler.spec.tsx` render-arg rewrite; +120 builder spec                                                                            |
| `resources`      | new `catalog.ts` (moved), `resources-node.ts`, `react/resources.tsx` (moved); `harness.ts` (`PlacementSource`); exports; devDep `@agentick/compiler`; README                                                                                                                                                                                                                                                                    | +100 new, +230 moved        | +140 (moved from compiler-react + builder)                                                                                                            |
| `mcp`            | new `integration/server-summary.ts` (moved), `integration/mcp-servers-node.ts`, `react/{index,mcp-servers}.tsx`; `integration/with-mcp.ts` (`PlacementSource` on the bridge bag, narrate comment); `package.json` (`./react` export, deps `@agentick/compiler-react`, optional peer `react`); README                                                                                                                            | +90 new, +190 moved         | +120                                                                                                                                                  |
| `knobs`          | new `section.ts` (moved), `knobs-node.ts`; `harness.ts` (`PlacementSource`, `AgentContextContributor`); `augment.ts` (`AgentContext.knob`); `react/knobs.tsx` (uses core, `Project` wrap, `{ groups }`); README                                                                                                                                                                                                                 | +110 new, +150 moved / −150 | +100                                                                                                                                                  |
| `state`          | `harness.ts` (`AgentContextContributor`), `augment.ts` (`AgentContext.state`)                                                                                                                                                                                                                                                                                                                                                   | +30                         | +40                                                                                                                                                   |
| `tool`           | new `tool-node.ts` (`tool()`); `index.ts`; README                                                                                                                                                                                                                                                                                                                                                                               | +45                         | +80                                                                                                                                                   |
| `model`          | `canonical-projection.ts` (tri-state narrate); README                                                                                                                                                                                                                                                                                                                                                                           | ±10                         | `narration-injection.spec.ts` +30                                                                                                                     |
| `session`        | `harness.ts:1228` narrate; `SpawnInput` doc                                                                                                                                                                                                                                                                                                                                                                                     | ±5                          | +20                                                                                                                                                   |
| `loop-executor`  | `harness.ts:1072-1077,1164` severity map + dedupe                                                                                                                                                                                                                                                                                                                                                                               | +20 / −6                    | +40                                                                                                                                                   |
| `app`            | `create-app.ts` (overloads, default `functionCompiler`), `react.ts` (`ReactElement`), `run.ts`, `harness.ts` (`root`, `AppHarness<P, R>`, narrate doc); `package.json` (+`@agentick/compiler`); README                                                                                                                                                                                                                          | +70 / −30                   | +600 (`render-rule.spec.tsx`, `render-rule.type.spec.ts`)                                                                                             |
| `gateway`        | `create-gateway.ts`, `harness.ts:1381-1402` (`root`, `Gateway<R>`), `react.ts`; README                                                                                                                                                                                                                                                                                                                                          | +40 / −20                   | +40                                                                                                                                                   |
| `eval`           | `types.ts:30` and the runner (`root`)                                                                                                                                                                                                                                                                                                                                                                                           | ±10                         | rename in fixtures                                                                                                                                    |
| `agentick`       | `src/index.ts` rewritten to the base; new `src/react.ts`; `src/server.ts`; `package.json` exports + typesVersions + optional peer; README                                                                                                                                                                                                                                                                                       | +120 / −100                 | +40                                                                                                                                                   |

Net source: about +1,000 new lines against −1,550 removed or moved out of `compiler-react`, with ~1,050 moved. The second compiler is ~350 lines because the pipeline is shared.

## 9. Call sites that break by design

- **Production:** none. Every example root in `example/` already places `<Timeline>` (`v2-otto/src/agent.tsx`, `v2-coding-agent/src/agent.tsx`, `v2-real/src/agent.tsx`). `packages/*/src` has no non-test agent root.
- **Tests:** 145 test files create an app or session with a root that doesn't mention `Timeline`. Most don't read model input and keep passing; the ones that do are the breakage. Candidates that read model input (heuristic grep, confirm by running the suite): `app/src/__tests__/{declarative-hooks-conformance,session-extensions,substrate-single-construction-site,round-trip-recorder,app-extensions,tasks-elicit,hooks-cascade,session-principal-lifecycle,app-substrate-factory,prefix-stability}.spec.*`, `gateway/src/__tests__/{gateway-extensions,telemetry-wire-ctx,wire-ctx-conformance,gateway-app-live-link}.spec.ts`, `transport-in-process/src/__tests__/{capabilities-changed-e2e,subscription-first-frame,typed-error-e2e,session-abort-e2e}.spec.ts`, `transport-websocket/src/__tests__/cancellation.spec.ts`, `transport/src/__tests__/wire-identity-hook.spec.ts`, `transport-unix-socket/src/__tests__/ndjson-frame-limit.spec.ts`, `mcp/src/__tests__/transport-factory.spec.tsx`, `live/src/__tests__/in-process-media-e2e.spec.ts`, `eval/src/__tests__/plugins.spec.tsx`, `code-host/src/__tests__/readme-examples.type.spec.ts`. Fix: add `<Timeline />` (or `timeline()`) to the root. The full set is unknown until the suite runs; the `UNPLACED_CONTENT` log line names each one.
- **Default-projection tests:** `compiler-react/src/__tests__/{default-projections,surfacing,explicit-surfacing,boundary-diagnostics}.spec.tsx`, `timeline/src/__tests__/{integration-with-compiler,hydrators}.spec.*`, `resources/src/react/__tests__/resource.spec.tsx`, `mcp/src/server/security/__tests__/pipeline.spec.ts`, `mcp/src/__tests__/mcp-declaration.spec.ts`, `app/src/__tests__/prefix-stability.spec.tsx`.
- **Narration tests:** `model/src/__tests__/narration-injection.spec.ts`, `mcp/src/integration/__tests__/narrate-opt-out.spec.ts`, `session/src/__tests__/structured-output.spec.ts`, `transport-in-process/src/__tests__/session-resume-e2e.spec.ts`.
- **Docs:** `packages/{timeline,compiler,compiler-react,prompts,app,model,mcp}/README.md`, `docs/site/DX-LEDGER.md` (the strength "The conversation folds in by default" becomes "Only what you declare reaches the model"), ADR 63 and ADR 95 (superseded note), ADR 44 (API superseded: no `agent()` wrapper; nodes in spec; the compiler in `@agentick/compiler`), `STATUS.md`.
- **Downstream (Knowify, informational):** `libs/ernesto-v2/src/apps/ernesto/agent/components/timeline.tsx:395` (`(entries, _budget, seqs)` → `({ entries, seqs })`); `agent.tsx:138-139` (`Resources` from `agentick/react`, `McpServers` from `@agentick/mcp/react`).

## 10. Tests

Adopter-entry tests live in `app/src/__tests__/render-rule.spec.tsx` (app dev-depends on compiler-react, timeline, knobs, resources), driven by `createApp` + `scriptedAdapter`, each run under both compilers where the claim covers both.

1. `same agent in both forms sends identical provider requests over two turns` — system + `timeline({ maxTokens })` + `resources()` + `knobs()` + a `tool()`, vs the JSX equivalent; compare the captured `LanguageModelInput` per step. If a hostId-derived id reaches the request, the fixture pins ids and the test says so.
2. `a conversation nothing places reaches the model as nothing and logs UNPLACED_CONTENT once` (both).
3. `two overlapping timeline placements send each entry once and log DUPLICATE_PLACEMENT` (both).
4. `a timeline split by disjoint filters is not a duplicate` (both).
5. `a knob set between steps re-renders the function root with the new value`.
6. `ctx.knob registers once across renders and the knobs section lists it`.
7. `an unplaced knob, resource catalog or MCP summary logs UNPLACED_CONTENT; placing it with render: () => null silences it` (both; the MCP case lives in `mcp/src/integration/__tests__/placement.spec.ts`).
8. `the timeline render callback receives { entries, budget, seqs }` (both).
9. `a tool() is callable only while the root returns it` — conditional on a knob; the handler is released when absent.
10. `an async function root awaits before compiling`.
11. `the model re-resolution re-runs the function root once with ctx.model set to the resolved model`.
12. `a delegated function-root agent receives its task through its own timeline()` — scripted `spawn` call with `agents: { extractor }`.
13. `a React element passed to the base createApp fails at mount with UnsupportedRoot`, and `a component passed to the React createApp fails at mount with UnsupportedRoot`.
14. `render-rule.type.spec.ts`: `createApp(Agent)` under `/react` is a type error; `createApp(<Agent />)` under the base is a type error; `agents` values follow the compiler's root type.
15. `narration is off by default; narrate: true opts the app in; annotations.narrate: true opts one tool in; app narrate: false wins`.
16. `compiler warnings log at warning level once per mount` (`loop-executor`).
17. `@agentick/compiler`: `materialize` unit specs — arrays, falsy nodes, numbers, `INVALID_NODE` for a React element, positions keep/attach/release, keyless deferred touching `position` throws.
18. `@agentick/compiler-react source names no harness slot` — scans `src/**` (excluding `__tests__`) for `bridges.timeline`, `bridges.resources`, `bridges.mcp`, `"mcpServerInfo"`, and `projectionKey: "timeline" | "resources" | "mcpServers" | "knobs"`.
19. `agentick root loads without react` — `vi.mock("react", () => { throw new Error("react imported"); })`, then import `agentick`.
20. Per package with the function compiler: `timeline()`, `resources()`, `knobs()`, `mcpServers()` builders produce the same IR as their components (in each owning package's `__tests__/integration-with-compiler.spec.tsx`).

## 11. Open questions

**Q1. A console sink for compiler warnings.** The session log has no default sink, so `UNPLACED_CONTENT` is loud only to whoever subscribes (`app/src/telemetry-defaults.ts` adds none). **Recommend** `console.warn` for compiler diagnostics at `warning` and above, once per mount per `(code, key)`, when `NODE_ENV !== "production"`, overridable by an app `onDiagnostic` hook. Moderate confidence.

**Q2. `window`.** Your option list for `timeline()` had `window`; today there is `limit` (newest N entries). **Recommend** `window` as the rename of `limit` in both forms. If you meant a token or context-window-relative budget, `maxTokens` already covers the first and ADR 113 the second.

**Q3. `knob_set` home.** **Recommend** it keeps riding the `knobs` placement in v1 (today's behaviour, no new seam). Registering it from the knobs capability like `resource_read` is blocked on the knobs harness not reaching `ctxExtensions` (`knobs/src/react/knobs.tsx` TODO); leave `TODO(knob-set-capability)` there.

**Q4. `createGateway` in the metapackage.** **Recommend** moving it from `agentick/server` to `agentick` and `agentick/react` (§7), so every root-accepting factory sits in the entry that matches its docs tab and `agentick/server` is transports and auth only. This reverses part of `402d46e95`.

**Q5. Typing `session.spawn({ agent })`.** **Recommend** `unknown` plus the mount-time `UnsupportedRoot` check. Threading `R` through `SessionHarnessProtocol` touches every session type for a call whose common path is `ctx.delegation.spawn({ agent: "name" })`, which is already checked against `agents`.
