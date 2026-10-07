# Spec: the render rule and the function compiler (wave 2b)

Covers A-18, A-21, D-07, D-16, D-17, D-18, F-12 and L5/L20 (`research/authoring.md`). The decisions Ryan made on 2026-09-28 are inputs here and are not reopened: the rule, the function compiler as the base compiler, node builders as package-owned primitives, the metapackage split, A-18's removal of default projections, no interop in v1, and the amendments (context assembly and materialization in the base, components, state two ways, `ctx.history`).

## 0. What the code does today

1. **Content arrives uninvited.** `compiler-react/src/harness/compiler-harness.ts:709-716` passes four lazy default projections to `collect`: `tools` (from `@agentick/compiler`), and `timeline`, `resources` and `mcpServerInfo` (from `compiler-react/src/harness/default-projections.ts`, 414 LOC, which reads `bridges.timeline`, `bridges.resources` and `bridges.mcp` by duck typing). `collect` runs each default whose key no `<project>` claimed and appends the result _after_ the tree-order stream (`compiler/src/collect/collect.ts:555-574`). A tree with no `<Timeline>` still sends the conversation; a registered resource catalog lands after it.
2. **Two surfacing components live in the wrong package.** `<Resources>` and `<McpServers>` are in `compiler-react/src/react/components/surfacing.tsx` and share text builders with the defaults. `<Knobs>` (`knobs/src/react/knobs.tsx:342-350`) renders a plain `<Section id="knobs">` with no placement key, so nothing can tell whether knobs were placed.
3. **Positional render props.** `<Timeline>` children are `(entries, budget, seqs)` (`timeline/src/react/timeline.tsx:70-75`); `<Resources>` is `(catalog)`, `<McpServers>` is `(servers)`, `<Knobs>` is `(groups)`.
4. **Narration is on by default.** `session/src/harness.ts:1228` (`options.narrate ?? true`) and `model/src/canonical-projection.ts:474` (`narrate = true`) inject `_summary` into every model-facing tool schema.
5. **Roots are `unknown`.** `app/src/create-app.ts:86`, `app/src/react.ts:40`, `AppHarnessOptions.rootElement` (`app/src/harness.ts:365`), `agents` (`:718`), `CreateSessionInput.rootElement` (`spec/src/protocol/app-harness.ts:159`), `CreateAppInput.rootElement` (`spec/src/protocol/gateway-harness.ts:102`), `SpawnInput.agent` (`spec/src/protocol/session-harness.ts:1352`), eval's `DefaultAppOverrides.rootElement` (`eval/src/types.ts:30`). `createApp(Agent)` typechecks (L5). The base `createApp` requires `compiler` (`app/src/harness.ts:482`); there is no compiler without React.
6. **The React compiler owns the whole compile pipeline.** Mount bookkeeping, the op plumbing, `collect`, the formatter pass, `renderToString` and the formatter-resolution helpers are all in `compiler-react/src/harness/compiler-harness.ts` (1,113 LOC). `compiler-react/src/template.ts:307` has a second copy of `applyFormatters`. A second compiler would copy ~500 lines.
7. **"What an agent reads at render" is spread over hooks.** `useActiveModel`, `useResponseFormat`, `useContextInfo` read `RenderContextContext`; `useSessionInfo` reads `bridges.session`; `useKnob`, `useSessionState`, `useTimeline` read their bridges. No compiler-agnostic object holds these.
8. **Handler state is dead.** `ctx.setState` (`spec/src/data/tool-handler.ts:114`) writes a private `Map` on the tool executor (`tool-executor/src/harness.ts:172,1080`) that no render reads. There is no handler `ctx.state`.
9. **Render diagnostics are logged quietly and repeatedly.** `loop-executor/src/harness.ts:1072-1077` logs `error` at `warning` and everything else at `debug`, every tick (`TODO(render-diagnostics-dedup)` at `:1164`). Nothing writes to the console.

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
>       timeline(),
>       knobs(),
>     ];
>   },
>   {
>     model,
>   },
> );
> ```
>
> `ctx.knob` declares the knob in this render and returns its committed value, or the initial one. `knobs()` places the knobs section and gives the model `knob_set`. When the model (or your code, through `session.knobs`) sets `verbose`, the next step renders with the new value.
>
> The root may be `async`: `await` what the step needs before returning nodes. There is no `useData`.
>
> | React                                             | Function root                                  |
> | ------------------------------------------------- | ---------------------------------------------- |
> | `useAgentContext()`                               | `ctx`                                          |
> | `useKnob`                                         | `ctx.knob(id, initial, options)`               |
> | `useSessionState`                                 | `ctx.state(key, initial)`                      |
> | `useHistory`                                      | `ctx.history`                                  |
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
> `timeline()` filters (`roles`, `filter`, `window`), applies the token budget, and places what's left at that position. `render` receives one object, `{ entries, budget, seqs }`, and returns what goes there. Omit it and each kept entry becomes one message. `timeline()` is the only way to place the conversation; `ctx.history` (§4.3) is for computing from, not for rendering.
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
- `ctx.fold` / `useFold` is a follow-up (§12).

## 3. Layers

```
@agentick/spec        node types · AgentContext · AgentContextContributor · NodePosition
                      PlacementSource · optional LifecycleProjectionTarget / TreeInterceptionSource
        ↓
@agentick/compiler    BaseCompilerHarness: op plumbing · assembleAgentContext · materialize
                      · positions · collect · placement check · formatter pass
        ↓
compilers             FunctionCompilerHarness (@agentick/compiler/function)   CompilerHarness (@agentick/compiler-react)
```

### 3.1 Spec protocols

`@agentick/spec`, compiler-free, so builders in any package type against them without depending on a compiler.

`data/agent-node.ts`:

```ts
export type AgentFn<P = unknown> = (
  ctx: AgentContext,
  props: P,
) => AgentNodes | Promise<AgentNodes>;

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
  readonly name: string;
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
export function deferred(
  name: string,
  resolve: AgentDeferred["resolve"],
  key?: string,
): AgentDeferred;
export function isAgentNode(value: unknown): value is AgentNode;
```

`type` is a contributor intrinsic (`message`, `section`, `project`, `tool`, …), the same strings the React components lower to. `name` labels errors and diagnostics.

`protocol/agent-context.ts`:

```ts
export interface AgentContext {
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

Packages add members by module augmentation of `AgentContext` and implement them on their bridge (§3.2). `PlacementSource` is in §6.2. `LifecycleProjectionTarget` and `TreeInterceptionSource` already exist and stay optional: a compiler implements them only if its idiom has tree lifecycle hooks or tree interceptors.

### 3.2 The base: `BaseCompilerHarness` in `@agentick/compiler`

Extracted from `compiler-react/src/harness/compiler-harness.ts` into `compiler/src/harness/base-compiler-harness.ts` (the name follows `BaseHarness`), plus two new modules:

- **Op plumbing.** `mount`, `rerender`, `renderTree` (+ `.fx`), `renderToString`, `unmount`, `handleMessage`; mount map; `mountGen`; `NotMounted` / `AlreadyMounted` / `RenderFailed` wrapping.
- **Context assembly** (`compiler/src/agent-context.ts`): `assembleAgentContext(bridges, renderContext): AgentContext`. Core fields come from `RenderTreeInput.renderContext` and `bridges.session`. Members come from every bridge where `isAgentContextContributor(bridge)`, iterated generically the way checkpointing iterates `isCheckpointCapable` (`spec/src/protocol/hook-bridges.ts:91`); `agentContext()` is called once per render. A key two contributors both define throws at mount. The base calls it once per `renderTree` and hands the object to `renderHost`.
- **Materialization** (`compiler/src/materialize.ts`): `materialize(nodes, ctx, positions, scope, idPrefix)` → `{ roots: HostInstance[], diagnostics, touched: Set<string> }`. Flattens arrays; drops `null`, `undefined`, `false`; strings and numbers become `createTextInstance`; elements become `createElementInstance(type, props, scope, { idPrefix })` with children appended; deferred nodes resolve with the render's `ctx` and a `NodePosition` and are materialized in place. Any other value is an `INVALID_NODE` error diagnostic and is dropped; a React element (`$$typeof` is `Symbol.for("react.transitional.element")` or `Symbol.for("react.element")`) gets "a React element in a function root; use `agentick/react`".
- **Positions** (`PositionTable`, same module): keyed by the deferred node's `key`. `keep` returns the value retained for that key in this mount, created on first use. `onCommitOnce` runs after the first render containing the key commits; its `Unsubscribe` runs when a later render doesn't contain the key, or at unmount. `commit(touched)` runs after a successful compile; `releaseAll()` at unmount. A keyless deferred node that touches `position` throws `MissingNodeKey` naming `node.name`.
- **Compile.** `compileHostTree(state, roots, diagnostics, pinned?)`: `collect` → placement check (§6.2) → `applyFormatters` → diagnostic mapping. `renderToStringBody`, `resolveFormatterFromMap`, `unresolvedFormatterDiagnostic`, `mimeForFormatter` move too; `compiler-react/src/template.ts` calls the exported `applyFormatters` instead of its copy.

Abstract members a compiler implements:

```ts
protected abstract createMount(input: MountInput, rootScope: HostScope): M;
protected abstract renderHost(
  state: M,
  ctx: AgentContext,
  input: RenderTreeInput,
): Promise<{
  readonly roots: readonly HostInstance[];
  readonly diagnostics: readonly ReconcileDiagnostic[];
  readonly iterations: number;
}>;
protected abstract replaceRoot(state: M, root: unknown): void;
protected abstract release(state: M): void;
```

### 3.3 The function compiler

`compiler/src/function/function-compiler.ts`, in `@agentick/compiler` because it needs nothing the package doesn't already depend on (`spec`, `runtime`, `formatters`, `utils`). `@agentick/app` adds `@agentick/compiler` to `dependencies` (rootward edge).

```ts
export function functionCompiler(options?: FunctionCompilerOptions): CompilerFactory<AgentFn>;

export interface FunctionCompilerOptions {
  readonly formatters?: ReadonlyMap<string, DefinedFormatter>;
  readonly defaultFormatterId?: string;
  readonly registry?: ContributorRegistry;
}
```

- `createMount`: `typeof input.element !== "function"` throws `UnsupportedRoot` (new `ReconcileError` subtype in spec) naming the fix. State: root fn, `props = input.rootInput ?? {}`, a `PositionTable`.
- `renderHost`: `materialize(await root(ctx, props), ctx, positions, rootScope, mountId)`, `iterations: 1`. A throw becomes `RenderFailed({ cause })`.
- `replaceRoot` swaps the fn; `release` calls `positions.releaseAll()`.
- Implements neither `LifecycleProjectionTarget` nor `TreeInterceptionSource`; the session's feature detection skips them.

Re-run semantics come from the loop, not the compiler: it calls `renderTree` before every model call, again when the render's tool set changed (`renderSynced`), and once more when `model:resolve` answers a different model (wave 2). Each call re-runs the root with a freshly assembled `ctx`; `ctx.model` is the model that render is for.

About 60 LOC.

### 3.4 The React compiler

`CompilerHarness` extends the base and keeps render-until-stable, the fiber root, the context providers, error-boundary and Suspense diagnostics, `dispatchLifecycle` and `collectTreeInterceptors`. Its `renderHost` provides the base-assembled `ctx` through a new `AgentContextContext` (replacing `RenderContextContext`; `useRenderContext` reads the envelope off `ctx`), then renders and returns the container's children. The class keeps its name (98 files reference it); `ReactCompilerHarness` rides the #243 XHarness sweep.

`useAgentContext(): AgentContext` (compiler-react) reads that context. Existing hooks become readers of it where their semantics allow:

| Hook                | Becomes                                             | What stays in the hook, and why                                                                                                                                                                             |
| ------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `useSessionInfo`    | `useAgentContext().session`                         | nothing                                                                                                                                                                                                     |
| `useActiveModel`    | `useAgentContext().model`                           | nothing                                                                                                                                                                                                     |
| `useResponseFormat` | `useAgentContext().responseFormat`                  | nothing                                                                                                                                                                                                     |
| `useContextInfo`    | `useAgentContext().contextInfo` for `contextWindow` | the tick-end / execution-end merge of `usedTokens` and `estimated`: those arrive by lifecycle today. It becomes a pure reader when the session's render-context resolver always supplies both (ADR 113 §2). |
| `useKnob`           | value through `useAgentContext().knob(...)`         | the `useSyncExternalStore` subscription (a memoized component bails out without it and reads a stale value), the setter, and the `momentary` reset (a lifecycle hook)                                       |
| `useSessionState`   | value through `useAgentContext().state(...)`        | the subscription and the setter (which gains the updater form, F-12)                                                                                                                                        |
| `useHistory` (new)  | `useAgentContext().history`                         | a subscription to the timeline, same reason as `useKnob`                                                                                                                                                    |

`useTimeline` stays internal to `<Timeline>` (it needs `seqs` and placement options) and leaves the metapackage; `useHistory` is the public reader.

### 3.5 The agnosticism check: an Angular compiler

It would implement the four abstract members: `createMount` builds its renderer and a `HostInstance` tree container; `renderHost` renders the root component with `ctx` provided through a DI token and returns the host roots; `replaceRoot` and `release` swap and destroy the component. It gets context assembly, placement checks, formatting, positions and diagnostics from the base. If it wants function-root nodes inside its templates, it calls `materialize`. It implements `LifecycleProjectionTarget` / `TreeInterceptionSource` only if it offers lifecycle hooks or tree interceptors. Every capability's `ctx` member, every builder, and every placement key reaches it without code from compiler-react.

## 4. Components (function compiler)

### 4.1 Definition

A component is a function of props and `ctx` that returns nodes:

```ts
export function component<P = void>(
  render: (props: P, ctx: AgentContext, position: NodePosition) => AgentNodes,
  options?: {
    readonly name?: string;
  },
): (props: P & { readonly key?: string }) => AgentDeferred;
```

`component` lives in `@agentick/compiler`. Calling the factory (`OpenTodos({ title })`) returns a deferred node; the base resolves it with the render's `ctx`. Composition is function calls. Context a parent wants to hand down is a closure or a prop, not a provider.

### 4.2 Identity

None by default. State lives in named stores or is derived from history, so a component's position in the output doesn't matter and re-running it is free. A `key` is required only where something attaches: a component that uses `position` must be called with `key`; without one the render fails with `MissingNodeKey` naming the component (`options.name ?? render.name`). `tool()` keys itself by tool name, which is already unique per tree (`DUPLICATE_TOOL_NAME`).

### 4.3 State, two ways

**A store.** `ctx.state(key, initial)` reads; a tool handler writes through the handler's `ctx.state`, which is the same per-session store `useSessionState` reads (F-12). `ctx.setState` and the tool executor's private map are deleted.

```ts
interface HandlerState {
  get<T>(key: string): T | undefined;
  set<T>(key: string, value: T): Promise<void>;
  update<T>(key: string, fn: (current: T | undefined) => T): Promise<void>;
  delete(key: string): Promise<void>;
}
```

`update` is a `StateHarness` op whose body reads and writes in one synchronous step, so two parallel tool calls updating one key both land. The slot is `ToolHandlerCtxExtensions.state`, augmented by `@agentick/state` and filled at dispatch, so it is compiler-agnostic and React handlers get it too.

**Derived from history.** `ctx.history.records` is every committed timeline entry, read-only, contributed by `TimelineHarness`. It is data to compute from. It is not a placement: rendering records as messages does not place the conversation, and `timeline()` stays the only way to do that.

### 4.4 Example: open todos, both ways

A store:

```ts
import { component, createApp, createTool, section, system, timeline, tool } from "agentick";
import { z } from "zod";

interface Todo {
  readonly title: string;
  readonly done: boolean;
}

const AddTodo = createTool({
  name: "add_todo",
  description: "Add a todo",
  inputSchema: z.object({
    title: z.string(),
  }),
  handler: async ({ title }, { ctx }) => {
    await ctx.state.update<Todo[]>("todos", (todos = []) => [
      ...todos,
      {
        title,
        done: false,
      },
    ]);
    return [
      {
        type: "text",
        text: "Added",
      },
    ];
  },
});

const OpenTodos = component<{ title: string }>((props, ctx) => {
  const open = ctx.state<Todo[]>("todos", []).filter((todo) => !todo.done);
  return section(
    {
      id: "open-todos",
      title: props.title,
    },
    open.map((todo) => `- ${todo.title}`).join("\n"),
  );
});

const app = await createApp(
  () => [
    system("You keep the user's todo list."),
    OpenTodos({ title: "Open todos" }),
    tool(AddTodo),
    timeline(),
  ],
  {
    model,
  },
);
```

```tsx
function OpenTodos({ title }: { title: string }) {
  const [todos] = useSessionState<Todo[]>("todos", []);
  const open = todos.filter((todo) => !todo.done);
  return (
    <Section id="open-todos" title={title}>
      {open.map((todo) => `- ${todo.title}`).join("\n")}
    </Section>
  );
}
```

Derived from history (the handler writes nothing; the list is the `add_todo` calls so far):

```ts
const titlesAdded = (records: readonly TimelineEntry[]) =>
  records
    .flatMap((record) => (record.kind === "message" ? record.message.content : []))
    .filter((block) => block.type === "tool_use" && block.name === "add_todo")
    .map((block) => String(block.input.title));

const OpenTodos = component<{ title: string }>((props, ctx) =>
  section(
    {
      id: "open-todos",
      title: props.title,
    },
    titlesAdded(ctx.history.records)
      .map((title) => `- ${title}`)
      .join("\n"),
  ),
);
```

```tsx
function OpenTodos({ title }: { title: string }) {
  const history = useHistory();
  return (
    <Section id="open-todos" title={title}>
      {titlesAdded(history.records)
        .map((todo) => `- ${todo}`)
        .join("\n")}
    </Section>
  );
}
```

## 5. Node builders

### 5.1 By package

| Builder                         | Package               | Produces                                                                                                                                              | React counterpart                                   |
| ------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `system(...children)`           | `@agentick/compiler`  | `message[role=system]`                                                                                                                                | `<System>`                                          |
| `user(...children)`             | `@agentick/compiler`  | `message[role=user]`                                                                                                                                  | `<User>`                                            |
| `assistant(...children)`        | `@agentick/compiler`  | `message[role=assistant]`                                                                                                                             | `<Assistant>`                                       |
| `grounding(...children)`        | `@agentick/compiler`  | `message[role=grounding]`                                                                                                                             | `<Grounding>`                                       |
| `messages(input)`               | `@agentick/compiler`  | one `message` per message-kind `TimelineEntry` (props = `entry.message`) or spec `Message`; other kinds skipped                                       | `<Message {...entry.message}>`                      |
| `section(options, ...children)` | `@agentick/compiler`  | `section[id,title,role]`                                                                                                                              | `<Section>`                                         |
| `component(render, options?)`   | `@agentick/compiler`  | a factory of deferred nodes (§4)                                                                                                                      | a function component                                |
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

`seqs` stays (Knowify's ernesto-v2 timeline reads it). `onEvict` stays a `<Timeline>`-only prop in v1: a function root has no effect phase; `TODO(timeline-on-evict)` in `timeline-node.ts`.

### 5.2 One core, two wrappers

| Package     | Core (new home)                                                                                                                                            | Builder file                          | React wrapper                                                                                                               |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `timeline`  | `src/placement.ts`: `placeTimeline(snapshot, options)` → `{ kept, evicted, budget, seqs }`; `src/token-budget.ts` moved from `src/react/`                  | `src/timeline-node.ts`                | `src/react/timeline.tsx` calls `placeTimeline` in `useMemo`; `src/react/use-history.ts` (new)                               |
| `resources` | `src/catalog.ts`: `resourcesCatalog(snapshot)` → `{ catalog, resources }` (moved `resourcesCatalogText`, `gloss`, `groupByPrefix`, `formatCatalogLine`)    | `src/resources-node.ts`               | `src/react/resources.tsx` (moved from compiler-react)                                                                       |
| `mcp`       | `src/integration/server-summary.ts`: `mcpServersText(infos)`, `mcpServerLine(info)` (moved)                                                                | `src/integration/mcp-servers-node.ts` | `src/react/mcp-servers.tsx`: `<McpServers>`, `<McpServerLine>` (moved)                                                      |
| `knobs`     | `src/section.ts`: `buildGroups`, `formatKnobsForModel`, `knobSetTool` as a `createTool` whose handler takes `use.knobs` (moved from `src/react/knobs.tsx`) | `src/knobs-node.ts`                   | `src/react/knobs.tsx` keeps `Knobs.Provider`/`Controls`; every section it renders sits in `<Project projectionKey="knobs">` |

`ctx` members contributed through `AgentContextContributor`:

| Member                            | Bridge            | Semantics                                                                                                                                               |
| --------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.knob(id, initial, options?)` | `KnobsHarness`    | registers when `!has(id)` (fire-and-forget), returns `get(id) ?? initial`. `options` is `UseKnobOptions` minus `momentary` (`TODO(fn-momentary-knob)`). |
| `ctx.state(key, initial)`         | `StateHarness`    | seeds when `!has(key)`, returns the value. Read-only.                                                                                                   |
| `ctx.history`                     | `TimelineHarness` | `{ records: readonly TimelineEntry[] }`, the committed log snapshot.                                                                                    |

## 6. Enforcement

### 6.1 Removed

- `compiler-react/src/harness/default-projections.ts` and `compiler-react/src/react/components/surfacing.tsx`; their exports leave `compiler-react/src/index.ts`.
- `compiler/src/collect/projection.ts` (`DefaultProjection`, `ProjectionSources`, `ProjectionResult`, `builtInToolsProjection`, `builtInDefaultProjections`) and `CollectInput.defaults`. Tool sources become `declarations.tools` directly, tagged `authored:tools`. `SurfacingProvenance` loses `default:${string}`.
- `projection-override` fragment → `placement { key, entries }`.
- `Transcript` (an alias of `Timeline`, `timeline/src/react/transcript.ts`).
- `ToolHandlerCtx.setState` (`spec/src/data/tool-handler.ts:76,114`), the tool executor's `stateStore` and its readers (`tool-executor/src/harness.ts:172,662-671,1080-1082`), and `fakeToolHandlerCtx`'s `setState` (`tool/src/testing/fake-tool-handler-ctx.ts:27,86`).
- Narration default: `session/src/harness.ts:1228` passes `options.narrate` through unset; `model/src/canonical-projection.ts` `buildTools(tools, narrate?: boolean)` injects when `narrate === true && annotation !== false`, or `narrate === undefined && annotation === true`. An app opts in with `narrate: true`; a tool or MCP server opts in with `narrate: true` while the app is silent; `narrate: false` on the app wins. Doc comments in `app/src/harness.ts:698`, `session/src/harness.ts:441`, `mcp/src/integration/with-mcp.ts:398`, `model/README.md:386`.

### 6.2 Detection (compiler-agnostic, in the base)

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

Implemented by `TimelineHarness`, `ResourcesHarness`, `KnobsHarness`, and the `{ client, clients }` bag `withMCP` publishes as `bridges.mcp`. `collect` returns `placed: ReadonlySet<string>`. `compileHostTree` adds, for each source whose key isn't placed and whose `unplaced()` is defined:

| Code                  | Severity                | Where             | Message                                                                                                                                  |
| --------------------- | ----------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `UNPLACED_CONTENT`    | warning                 | `compileHostTree` | the source's sentence + "Place it: `<builder>()` in a function root, `<Component />` in JSX."; metadata `{ key, count }`                 |
| `DUPLICATE_PLACEMENT` | error                   | `collect` fold    | "Entry `<id>` is placed twice under `<key>`; the second is dropped." Tracked per key by entry `id`; entries without an id aren't checked |
| `INVALID_NODE`        | error                   | `materialize`     | §3.2                                                                                                                                     |
| `MissingNodeKey`      | thrown → `RenderFailed` | `PositionTable`   | "`<name>` uses its position and needs a key: `<name>({ key, … })`."                                                                      |

A placement that renders nothing still counts as placed.

### 6.3 The log

`loop-executor/src/harness.ts:1072-1077`: map `error` → `error`, `warning` → `warning`, `info` → `debug`, and log each `(code, metadata.key ?? path)` once per mount (resolves `TODO(render-diagnostics-dedup)`). Existing compiler warnings (`SECTION_WITHOUT_SYSTEM`, `MID_STREAM_SYSTEM`, `formatter-unresolved`) become visible at `warning` too. Whether it also reaches the console is Q1.

## 7. Every root-accepting API, both forms

`CompilerFactory` gains a phantom root type: `CompilerFactory<R = unknown>`. `functionCompiler(): CompilerFactory<AgentFn>`, `reactCompiler(): CompilerFactory<ReactElement>`. `AppHarness<P, R>` carries it. `rootElement` is renamed `root` everywhere.

| API                                                    | `agentick` / base                                                                                                                                                  | `agentick/react` / `…/react`                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `createApp(root, options?)`                            | `root: AgentFn<P>`; `compiler` defaults to `functionCompiler()`; overload `createApp<R>(root: R, options & { compiler: CompilerFactory<R> })` for custom compilers | `root: ReactElement`; `compiler` defaults to `reactCompiler()`. `createApp(Agent)` is a type error |
| `run(root, options)`                                   | as `createApp`                                                                                                                                                     | as `createApp`                                                                                     |
| `app.createSession({ root })`                          | `root?: R`                                                                                                                                                         | `root?: R`                                                                                         |
| `createApp({ agents })`                                | `Record<string, R>`                                                                                                                                                | `Record<string, R>`                                                                                |
| `createGateway()` / `gateway.createApp(root, options)` | `Gateway<AgentFn>`, default `functionCompiler()`                                                                                                                   | `Gateway<ReactElement>`, default `reactCompiler()` (`gateway/src/react.ts`)                        |
| `session.spawn({ agent })` (`SpawnInput.agent`)        | `unknown` at the session protocol; the bound compiler's mount throws `UnsupportedRoot` (Q5)                                                                        | same                                                                                               |
| `ctx.delegation.spawn({ agent })`                      | a name string (unchanged)                                                                                                                                          | same                                                                                               |
| eval `DefaultAppOverrides.root`                        | `unknown` (renamed)                                                                                                                                                | same                                                                                               |

The React compiler's `createMount` throws `UnsupportedRoot` for a non-element root, so `createApp(Agent as any)` fails at runtime too.

## 8. Metapackage split

| Entry                  | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentick`             | `createApp`, `run`, `createGateway`, `AppHarness`, `functionCompiler`; `component`, `system`, `user`, `assistant`, `grounding`, `messages`, `section`, `tool`, `timeline`, `resources`, `knobs`; `createTool`, `defineTimeline`, `compactEntries`, `gate`, `stopOnTools`, `createToolGroup`, `delegationTools`, `delegationHandlers`, `generate`, `generateObject`, `withRetry`, `withFallback`; types incl. `AgentFn`, `AgentContext`, `AgentNodes` |
| `agentick/react` (new) | React `createApp`, `run`, `createGateway`; `reactCompiler`; every component and hook `src/index.ts` exports today from `compiler-react`, plus `useAgentContext`; `createTool`, `Tool`; `Timeline`, `Compaction`, `useHistory`; `Knobs`, `useKnob`; `useSessionState`; `useGate`; `Resources`                                                                                                                                                         |
| `agentick/server`      | transports and auth helpers only; `createGateway` moves to the two entries above (Q4)                                                                                                                                                                                                                                                                                                                                                                |

`mcpServers` / `<McpServers>` stay in `@agentick/mcp` and `@agentick/mcp/react`: MCP is an optional install. `react` becomes an optional peer (`peerDependenciesMeta`); the `agentick` root imports nothing from `react` or `compiler-react`. `metapackage.md` §2.3.1 is superseded by this table; coordinate with spec-meta.

## 9. Changes by package

LOC are estimates; moved lines are counted once, in the destination.

| Package          | Files                                                                                                                                                                                                                                                                                                                                                                                                                                    | Source LOC                  | Test LOC                                                                                                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec`           | new `data/agent-node.ts`; new `protocol/agent-context.ts`; `protocol/hook-bridges.ts` (`PlacementSource`); `protocol/compiler.ts` (`CompilerFactory<R>`); errors (`UnsupportedRoot`, `MissingNodeKey`); `data/rendered-tree.ts` (provenance); `data/tool-handler.ts` (−`setState`); `protocol/state-harness.ts` (`update`); `protocol/app-harness.ts`, `gateway-harness.ts`, `session-harness.ts` (`root` rename, docs)                  | +230 / −30                  | +70                                                                                                                                                                           |
| `compiler`       | new `harness/base-compiler-harness.ts` (moved from compiler-react); new `agent-context.ts` (`assembleAgentContext`); new `materialize.ts` (`materialize`, `PositionTable`); new `component.ts`; new `function/function-compiler.ts`; new `nodes.ts`; new `placement.ts`; delete `collect/projection.ts`; `collect/collect.ts`, `collect/contributors/project.ts`, `collect/fragments.ts`; `index.ts`; README                             | +480 new, +480 moved / −150 | +460                                                                                                                                                                          |
| `compiler-react` | delete `harness/default-projections.ts`, `react/components/surfacing.tsx`; `harness/compiler-harness.ts` extends the base; new `react/agent-context-context.ts`, `react/hooks/use-agent-context.ts`; `use-session-info.ts`, `use-active-model.ts`, `use-response-format.ts`, `use-context-info.ts`, `use-render-context.ts` read it; `factory.ts`; `template.ts`; `index.ts`, `react/components/index.ts`; comments naming slots; README | −1,070 / +190               | delete `default-projections.spec.tsx` (145), rewrite `surfacing.spec.tsx`, move `explicit-surfacing.spec.tsx` to resources/mcp; +30 architecture test; +40 hook-reader parity |
| `timeline`       | new `placement.ts`, `timeline-node.ts`; move `react/token-budget.ts`; `harness.ts` (`PlacementSource`, `AgentContextContributor` for `history`); `augment.ts` (`AgentContext.history`); new `react/use-history.ts`; `react/timeline.tsx` (core, `{ entries, budget, seqs }`, `window`); delete `react/transcript.ts`; exports; README                                                                                                    | +190 / −100                 | `integration-with-compiler.spec.tsx` render-arg rewrite; +160                                                                                                                 |
| `resources`      | new `catalog.ts` (moved), `resources-node.ts`, `react/resources.tsx` (moved); `harness.ts` (`PlacementSource`); exports; devDep `@agentick/compiler`; README                                                                                                                                                                                                                                                                             | +100 new, +230 moved        | +140                                                                                                                                                                          |
| `mcp`            | new `integration/server-summary.ts` (moved), `integration/mcp-servers-node.ts`, `react/{index,mcp-servers}.tsx`; `integration/with-mcp.ts` (`PlacementSource`, narrate comment); `package.json` (`./react`, dep `@agentick/compiler-react`, optional peer `react`); README                                                                                                                                                               | +90 new, +190 moved         | +120                                                                                                                                                                          |
| `knobs`          | new `section.ts` (moved), `knobs-node.ts`; `harness.ts` (`PlacementSource`, `AgentContextContributor`); `augment.ts` (`AgentContext.knob`); `react/use-knob.ts` (reads `ctx.knob`); `react/knobs.tsx`; README                                                                                                                                                                                                                            | +110 new, +150 moved / −170 | +100                                                                                                                                                                          |
| `state`          | `harness.ts` (`AgentContextContributor`, `update` op); `augment.ts` (`AgentContext.state`, `ToolHandlerCtxExtensions.state`); new `handler-state.ts` (`HandlerState` over the harness); `react/use-session-state.ts` (reads `ctx.state`, updater setter); README                                                                                                                                                                         | +110 / −10                  | +120                                                                                                                                                                          |
| `tool-executor`  | `harness.ts`: delete `stateStore`, `setState`, the readers; fill `state` in the handler ctx at dispatch (below)                                                                                                                                                                                                                                                                                                                          | +15 / −30                   | update 2 specs                                                                                                                                                                |
| `session`        | `session-bridges.ts`: hand the per-session `StateHarness` to the tool executor's dispatch ctx; `harness.ts:1228` narrate; `SpawnInput` doc                                                                                                                                                                                                                                                                                               | +15 / −3                    | +20                                                                                                                                                                           |
| `tool`           | new `tool-node.ts`; `testing/fake-tool-handler-ctx.ts` (−`setState`, +`state` double); `index.ts`; README                                                                                                                                                                                                                                                                                                                                | +60 / −5                    | +80                                                                                                                                                                           |
| `model`          | `canonical-projection.ts` (tri-state narrate); README                                                                                                                                                                                                                                                                                                                                                                                    | ±10                         | +30                                                                                                                                                                           |
| `loop-executor`  | `harness.ts:1072-1077,1164` severity map + dedupe                                                                                                                                                                                                                                                                                                                                                                                        | +20 / −6                    | +40                                                                                                                                                                           |
| `app`            | `create-app.ts`, `react.ts`, `run.ts`, `harness.ts` (`root`, `AppHarness<P, R>`, narrate doc); `package.json` (+`@agentick/compiler`); README                                                                                                                                                                                                                                                                                            | +70 / −30                   | +750 (`render-rule.spec.tsx`, `render-rule.type.spec.ts`)                                                                                                                     |
| `gateway`        | `create-gateway.ts`, `harness.ts:1381-1402` (`root`, `Gateway<R>`), `react.ts`; README                                                                                                                                                                                                                                                                                                                                                   | +40 / −20                   | +40                                                                                                                                                                           |
| `eval`           | `types.ts:30`, runner (`root`)                                                                                                                                                                                                                                                                                                                                                                                                           | ±10                         | fixture rename                                                                                                                                                                |
| `agentick`       | `src/index.ts` rewritten to the base; new `src/react.ts`; `src/server.ts`; `package.json`; README                                                                                                                                                                                                                                                                                                                                        | +120 / −100                 | +40                                                                                                                                                                           |

The handler `state` slot: the knobs TODO (`knobs/src/react/knobs.tsx`, `knob_set`) records that core session bridges are built in `buildSessionBridges` after the tool executor, so `ctxExtensions` can't carry them. The fix here is a dispatch-time resolver on the tool executor (`ctxResolvers: Record<string, () => unknown>`, read when the handler ctx is built), which `session-bridges.ts` binds after constructing `StateHarness`. Unknown whether construction order allows passing it directly; the implementer checks `session-bridges.ts:284` first.

Net source: about +1,100 new lines against −1,640 removed or moved out, with ~1,050 moved. The function compiler itself is ~60 lines; the base carries ~480 new lines that every compiler shares.

## 10. Call sites that break by design

- **Production:** none. Every example root in `example/` already places `<Timeline>` (`v2-otto/src/agent.tsx`, `v2-coding-agent/src/agent.tsx`, `v2-real/src/agent.tsx`). `packages/*/src` has no non-test agent root. Grep `setState(` in handlers before deleting it; unknown outside tests.
- **Tests:** 145 test files create an app or session with a root that doesn't mention `Timeline`. Most don't read model input and keep passing. Candidates that do (heuristic grep, confirm by running the suite): `app/src/__tests__/{declarative-hooks-conformance,session-extensions,substrate-single-construction-site,round-trip-recorder,app-extensions,tasks-elicit,hooks-cascade,session-principal-lifecycle,app-substrate-factory,prefix-stability}.spec.*`, `gateway/src/__tests__/{gateway-extensions,telemetry-wire-ctx,wire-ctx-conformance,gateway-app-live-link}.spec.ts`, `transport-in-process/src/__tests__/{capabilities-changed-e2e,subscription-first-frame,typed-error-e2e,session-abort-e2e}.spec.ts`, `transport-websocket/src/__tests__/cancellation.spec.ts`, `transport/src/__tests__/wire-identity-hook.spec.ts`, `transport-unix-socket/src/__tests__/ndjson-frame-limit.spec.ts`, `mcp/src/__tests__/transport-factory.spec.tsx`, `live/src/__tests__/in-process-media-e2e.spec.ts`, `eval/src/__tests__/plugins.spec.tsx`, `code-host/src/__tests__/readme-examples.type.spec.ts`. Fix: add `<Timeline />` or `timeline()`. The full set is unknown until the suite runs; the `UNPLACED_CONTENT` log line names each one.
- **Default-projection tests:** `compiler-react/src/__tests__/{default-projections,surfacing,explicit-surfacing,boundary-diagnostics}.spec.tsx`, `timeline/src/__tests__/{integration-with-compiler,hydrators}.spec.*`, `resources/src/react/__tests__/resource.spec.tsx`, `mcp/src/server/security/__tests__/pipeline.spec.ts`, `mcp/src/__tests__/mcp-declaration.spec.ts`, `app/src/__tests__/prefix-stability.spec.tsx`.
- **Narration tests:** `model/src/__tests__/narration-injection.spec.ts`, `mcp/src/integration/__tests__/narrate-opt-out.spec.ts`, `session/src/__tests__/structured-output.spec.ts`, `transport-in-process/src/__tests__/session-resume-e2e.spec.ts`.
- **Docs:** `packages/{timeline,compiler,compiler-react,prompts,app,model,mcp,state,tool,tool-executor}/README.md`; `CLAUDE.md` (the Stateful Tool Pattern uses `ctx.setState`); `docs/site/DX-LEDGER.md` (the strength "The conversation folds in by default" becomes "Only what you declare reaches the model"; F-12 and N-28 resolved); ADR 63 and ADR 95 (superseded note); ADR 44 (API superseded: no `agent()` wrapper, nodes in spec, compiler in `@agentick/compiler`); `STATUS.md`.
- **Downstream (Knowify, informational):** `libs/ernesto-v2/src/apps/ernesto/agent/components/timeline.tsx:395` (`(entries, _budget, seqs)` → `({ entries, seqs })`); `agent.tsx:138-139` (`Resources` from `agentick/react`, `McpServers` from `@agentick/mcp/react`).

## 11. Tests

Adopter-entry tests live in `app/src/__tests__/render-rule.spec.tsx` (app dev-depends on compiler-react, timeline, knobs, resources, state), driven by `createApp` + `scriptedAdapter`, each run under both compilers where the claim covers both.

1. `same agent in both forms sends identical provider requests over two turns`: system + `timeline({ maxTokens })` + `resources()` + `knobs()` + a `tool()`, vs the JSX equivalent; compare the captured `LanguageModelInput` per step. If a hostId-derived id reaches the request, the fixture pins ids and the test says so.
2. `OpenTodos from a store sends identical requests in both compilers`: scripted `add_todo` call, then a second step; the section lists the todo.
3. `OpenTodos derived from history sends identical requests in both compilers`.
4. `a handler's ctx.state.update is visible to the next step's ctx.state and to useSessionState`.
5. `two parallel handlers updating one key both land`.
6. `a component that uses its position without a key fails the render with MissingNodeKey naming it`.
7. `a conversation nothing places reaches the model as nothing and logs UNPLACED_CONTENT once` (both).
8. `two overlapping timeline placements send each entry once and log DUPLICATE_PLACEMENT` (both).
9. `a timeline split by disjoint filters is not a duplicate` (both).
10. `a knob set between steps re-renders the function root with the new value`.
11. `ctx.knob registers once across renders and the knobs section lists it`.
12. `an unplaced knob, resource catalog or MCP summary logs UNPLACED_CONTENT; placing it with render: () => null silences it` (both; the MCP case in `mcp/src/integration/__tests__/placement.spec.ts`).
13. `the timeline render callback receives { entries, budget, seqs }` (both).
14. `a tool() is callable only while the root returns it`: conditional on a knob; the handler is released when absent.
15. `an async function root awaits before compiling`.
16. `the model re-resolution re-runs the function root once with ctx.model set to the resolved model`.
17. `useAgentContext and the function root's ctx carry the same session, model, contextInfo, responseFormat and history for one step`.
18. `a delegated function-root agent receives its task through its own timeline()`: scripted `spawn` call with `agents: { extractor }`.
19. `a React element passed to the base createApp fails at mount with UnsupportedRoot`, and `a component passed to the React createApp fails at mount with UnsupportedRoot`.
20. `render-rule.type.spec.ts`: `createApp(Agent)` under `/react` is a type error; `createApp(<Agent />)` under the base is a type error; `agents` values follow the compiler's root type; `ctx.setState` no longer exists on the handler ctx.
21. `narration is off by default; narrate: true opts the app in; annotations.narrate: true opts one tool in; app narrate: false wins`.
22. `compiler warnings log at warning level once per mount` (`loop-executor`).
23. `@agentick/compiler`: `materialize` and `PositionTable` specs: arrays, falsy nodes, numbers, `INVALID_NODE` for a React element, keep/attach/release, `MissingNodeKey`; `assembleAgentContext` merges contributors and throws on a duplicate member.
24. `@agentick/compiler-react source names no harness slot`: scans `src/**` (excluding `__tests__`) for `bridges.timeline`, `bridges.resources`, `bridges.mcp`, `"mcpServerInfo"`, and `projectionKey: "timeline" | "resources" | "mcpServers" | "knobs"`.
25. `agentick root loads without react`: `vi.mock("react", () => { throw new Error("react imported"); })`, then import `agentick`.
26. Per owning package with the function compiler: `timeline()`, `resources()`, `knobs()`, `mcpServers()` produce the same IR as their components (each package's `__tests__/integration-with-compiler.spec.tsx`).

## 12. Follow-ups

**`ctx.fold` / `useFold`.** A named reduction over history, cached incrementally: `ctx.fold("todos", { initial: [], step: (todos, record) => … })`. The base keeps `(name → { value, lastSeq })` per mount and applies `step` only to records past `lastSeq`, so a long conversation isn't re-reduced every render. A branch or compaction that rewrites the log resets the cache (detected by seq regression). `useFold` reads the same cache in React. Not in 2b: `ctx.history` covers the need until the cost shows up.

## 13. Open questions

**Q1. A console sink for compiler warnings.** The session log has no default sink, so `UNPLACED_CONTENT` is loud only to whoever subscribes (`app/src/telemetry-defaults.ts` adds none). **Recommend** `console.warn` for compiler diagnostics at `warning` and above, once per mount per `(code, key)`, when `NODE_ENV !== "production"`, overridable by an app `onDiagnostic` hook. Moderate confidence.

**Q2. `window`.** Your option list for `timeline()` had `window`; today there is `limit` (newest N entries). **Recommend** `window` as the rename of `limit` in both forms. If you meant a token or context-window-relative budget, `maxTokens` covers the first and ADR 113 the second.

**Q3. `knob_set` home.** **Recommend** it keeps riding the `knobs` placement in v1. The `ctxResolvers` seam (§9) would also let the knobs capability register it like `resource_read`; do that as a follow-up and leave `TODO(knob-set-capability)` in `knobs-node.ts`.

**Q4. `createGateway` in the metapackage.** **Recommend** moving it from `agentick/server` to `agentick` and `agentick/react` (§8), so every root-accepting factory sits in the entry that matches its docs tab and `agentick/server` is transports and auth only. This reverses part of `402d46e95`.

**Q5. Typing `session.spawn({ agent })`.** **Recommend** `unknown` plus the mount-time `UnsupportedRoot` check. Threading `R` through `SessionHarnessProtocol` touches every session type for a call whose common path is `ctx.delegation.spawn({ agent: "name" })`, already checked against `agents`.
