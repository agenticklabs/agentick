# @agentick/compiler

**A compiler turns an agent definition into the one thing a provider can consume: a `RenderedTree`.** This package owns every part of that pipeline that isn't tied to a JSX runtime — the host-tree shapes, the contributor protocol, the `collect` walker, the built-in vocabulary, placement, and the reference bridges.

The split matters because the vocabulary is not React's. `<Section>`, `<Tool>`, `<Message>`, every content block — those are contributors living here, so an Angular binding, a custom DSL, or a plain-object test harness all produce the same IR through the same code. Nothing in this package imports React.

## Install

```bash
npm install @agentick/compiler
```

Subpaths: `.` (the pipeline) and `/testing` (a pass-through compiler and protocol doubles). Most adopters get this transitively through [@agentick/compiler-react](../compiler-react) and never import it directly — you reach for it when you're writing a compiler, a contributor, or a test that needs a compiler to exist without rendering anything.

## Quick start

A host tree in, a `RenderedTree` out. No JSX, no session, no model:

```ts
import {
  collect,
  createBuiltInRegistry,
  createElementInstance,
  createTextInstance,
  rootScope,
} from "@agentick/compiler";

const section = createElementInstance("section", { title: "Guidance" }, rootScope);
const text = createTextInstance("Answer concisely.");
text.parent = section;
section.children.push(text);

const { tree, diagnostics } = collect({
  roots: [section],
  registry: createBuiltInRegistry(),
  rootScope,
});

// A `<section>` on its own is content with no message to belong to, so it
// becomes one at its own position.
tree.context.entries; // [{ kind: "message", role: "grounding", id, content: [{ type: "text", text: "# Guidance\nAnswer concisely." }] }]
```

That is the whole contract a concrete compiler has to meet: build host instances however your framework does it, then hand the roots to `collect`. `createBuiltInRegistry()` supplies the entire vocabulary.

## Two layers

**Layer A is the host tree** — a mutable, transient structure that never crosses the protocol boundary. `ElementInstance` carries a component identity (`type`), a props bag, ordered `children`, a parent pointer, a stable `hostId`, and the `HostScope` captured when it was created. `TextInstance` is a string leaf.

`HostScope` is how formatter selection stays lexical instead of living in a module-level registry — a multi-tenant server can't isolate a global map per mount, so scope is immutable and replaced at boundaries:

```ts
import { createHostScope, resolveFormatter, withFormatter } from "@agentick/compiler";

const scope = createHostScope({ formatter: { id: "markdown" }, path: ["root"] });
const nested = withFormatter(scope, { formatter: { id: "xml" }, purpose: "section" });

resolveFormatter(nested, "section"); // { id: "xml" }  — purpose-specific binding
resolveFormatter(nested); // { id: "markdown" } — falls back to the default
```

A `<format formatter={ref} purpose?={p}>` node is the canonical scope provider: `collect` recognizes it, derives a new scope for the subtree, and contributes nothing itself. A malformed one passes through with the parent scope rather than failing the walk.

**Layer B is the contributor protocol.** `collect` walks the tree, dispatches each element to a `Contributor` by component identity, and folds the resulting `IRFragment`s into one `RenderedTree`. An element with no registered contributor is a **passthrough** — its children are walked and their contributions pooled, which is what makes fragments and arbitrary wrapper components compose for free.

## Writing a contributor

One contributor per host type. Return `IRFragment`s; use `ctx` to recurse, fold content, derive ids, and read the in-scope formatter:

```ts
import { NO_FRAGMENTS, createBuiltInRegistry } from "@agentick/compiler";
import type { CollectContext, Contributor, ElementInstance, IRFragment } from "@agentick/compiler";
import type { MessageEntry } from "@agentick/spec";

const bannerContributor: Contributor = {
  type: "banner",
  contribute(instance: ElementInstance, ctx: CollectContext): readonly IRFragment[] {
    const text = ctx.collectText(instance);
    if (text.length === 0) return NO_FRAGMENTS;
    const entry: MessageEntry = {
      kind: "message",
      role: "grounding",
      id: ctx.stableId("banner", instance),
      content: [{ type: "text", text }],
      renderedWith: ctx.formatter("message"),
    };
    return [{ kind: "context-entry", entry }];
  },
};

const registry = createBuiltInRegistry();
registry.register(bannerContributor); // throws on a duplicate type
```

`register` refuses to shadow an existing type; `override` replaces deliberately. That's the escape hatch for a harness that needs private element semantics the base vocabulary can't express — it registers its own contributor rather than the compiler growing a dependency on the harness:

```ts
registry.override({ type: "section", contribute: () => NO_FRAGMENTS }); // drop every <section>
```

Use `override` sparingly. The vocabulary belongs here, and a harness-owned contributor is the exception.

### The drift gate

A contributor hand-assembles a spec value, so a **new optional field on the spec type compiles everywhere and is silently dropped**. That bug class already cost two passes of missing `ToolDeclaration.aliases` and `providerOptions`.

The guard is type-level. Each contributor partitions its spec type's keys into what it forwards from props and what it supplies itself, then asserts the partition is total:

```ts
import type { Exhausted, UnhandledSpecKeys } from "@agentick/compiler";

type BannerSpec = { readonly kind: "message"; readonly id: string; readonly role: string };
type Forwarded = "role";
type Supplied = "kind" | "id";
type _conformance = Exhausted<UnhandledSpecKeys<BannerSpec, Forwarded, Supplied>>;
```

A spec key in neither partition makes `UnhandledSpecKeys` non-`never`, `Exhausted` refuses to resolve, and `tsc` fails at that contributor until you triage the field. Because both partitions are bounded by `keyof Spec`, a key the spec _removed_ fails at the same site — the partition can't rot in either direction. Block contributors compose the shared frozen `BaseBlockKey` roster, so one new `BaseContentBlock` field trips every block at once.

Three contributors carry a documented exception with no partition: `content-passthrough` (its prop _is_ `ContentBlock[]`), `project` (emits a compiler-internal fragment with no spec type), and the semantic-HTML contributors (raw attributes flow into an open `SemanticNode.props`, so the assertion guards the output shape instead).

## Content and placement

`collect` folds content in tree order. Nothing reaches the IR that the tree didn't produce.

**Content** is `<Message>` / `<Section>` / text written directly in the tree. It appends to the entry stream in tree order.

A `<Section>` is content in the strict sense: it emits a `section-content` fragment, not an entry, and where those blocks land is the CONTAINER's call. Inside a `<message>` they splice into that message's content; at entry level the collector wraps them in an anonymous `role: "grounding"` message at that position. This is also the fix for a real defect — a `<section>` nested in a `<message>` used to fall off the content walker's fragment switch and vanish with no diagnostic.

**Placements** put a framework content source (the conversation, the resource catalog, the knobs section, the MCP server summary) at a position. A `<project projectionKey="…">` node is one: its entry-level children fold into one `placement` fragment, and `collect` reports the key in `placed`:

```ts
const project = createElementInstance("project", { projectionKey: "timeline" }, rootScope);
// ... append the <message> children a <Timeline> placed ...
const { tree, placed } = collect({
  roots: [project],
  registry: createBuiltInRegistry(),
  rootScope,
});
placed.has("timeline"); // true, even when the placement rendered nothing
```

The same entry id placed twice under one key is dropped the second time with a `DUPLICATE_PLACEMENT` error. Tool declarations and diagnostics inside a `<project>` subtree pass through unchanged. A `<project>` with no `projectionKey` contributes a `MISSING_PROJECTION_KEY` warning.

`BaseCompilerHarness` then asks every bridge that is a `PlacementSource` whether it holds content under a key nothing placed, and adds one `UNPLACED_CONTENT` warning per such key.

Every entry and tool is provenance-tagged on `tree.provenance`: `authored:content` for content, `authored:<key>` for a placement, `authored:tools` for a tool declaration.

## The function compiler and `BaseCompilerHarness`

`functionCompiler()` mounts a root `(ctx, props) => nodes` and re-runs it on every render with that render's `AgentContext`. Nodes come from builders: `system`, `user`, `assistant`, `grounding`, `section`, `message`, `messages`, `tag`, and `component`.

```ts
import { component, functionCompiler, section, system } from "@agentick/compiler";

const Facts = component<{ title: string }>((props, ctx) =>
  section({ id: "facts", title: props.title }, `Model: ${ctx.model?.modelId ?? "unknown"}`),
);

const compiler = functionCompiler();
const root = () => [system("You are terse."), Facts({ title: "Facts" })];
```

A content block from `blocks.*` (`@agentick/spec/blocks`, `blocks` from `agentick`) is a node too. It lands where it is placed, exactly as React's `<Image>` does:

```ts
import { section, system, user } from "@agentick/compiler";
import { blocks } from "@agentick/spec";

const root = () => [
  system("Answer from the order.", section({ id: "order" }, blocks.json(order))),
  user("What's in this photo?", blocks.image(blocks.source.url(photoUrl))),
];
```

`tag(name, props, ...children)` is an application tag, the function form of `<relevant-context source="rag">…</relevant-context>`. It lowers to the same custom block. The name must contain a hyphen: `tag("single", {})` fails to typecheck and throws `InvalidElement`.

```ts
system("Rules.", tag("relevant-context", { source: "rag" }, retrieved));
```

Content blocks are parents, never children: one inside an application tag drops with `BLOCK_NOT_NESTABLE`.

A component that keeps state with its `position` argument needs a `key`. Without one the render fails with `MissingNodeKey`. A root that isn't a function fails at mount with `UnsupportedRoot`.

Both compilers extend `BaseCompilerHarness`, which owns the op plumbing, `assembleAgentContext`, `collect`, the placement check and the formatter pass. A new compiler implements `createMount`, `renderHost`, `replaceRoot` and `release`. `materialize` turns agent nodes into host instances for any compiler that wants them.

## JSX without React

`@agentick/compiler/jsx-runtime` compiles JSX to agent nodes (`agentick/jsx-runtime` re-exports it). A lowercase tag becomes an element; a capitalized one is a component `(props, ctx, position) => nodes`, deferred to render; `key` is the node key; `component()` factories and builders work as tags and children.

```tsx
/** @jsxImportSource @agentick/compiler */
import { Section, System, type AgentComponent } from "@agentick/compiler";

const Facts: AgentComponent<{ title: string }> = (props, ctx) => (
  <Section id="facts" title={props.title}>
    Model: {ctx.model?.modelId ?? "unknown"}
  </Section>
);

const root = () => (
  <>
    <System>You are terse.</System>
    <Facts title="Facts" />
  </>
);
```

`System`, `User`, `Assistant`, `Grounding`, `Section`, `Message` and `Model` (over the `model()` builder) live here, with the content blocks under React's names: `<Text>`, `<Code>`, `<Image>`, `<Audio>`, `<Video>`, `<ToolResult>` (`<json>`, `<document>`, `<csv>` are lowercase intrinsics); `Timeline`, `Knobs`, `Resources`, `Tool` and `McpServers` live beside their builders. The `JSX` namespace is exported from the runtime module only, so its intrinsics exist only in files that opt in. See `docs/site/specs/jsx-runtime.md`.

## `defineCompiler`

A callback bundle that satisfies the compiler protocol. Reach for it when React isn't the right fit — another framework, a custom DSL, or a stub:

```ts
import { defineCompiler } from "@agentick/compiler";
import { SPEC_VERSION } from "@agentick/spec";

export const myCompiler = defineCompiler({
  mount: async () => ({ mountId: "m_1" }),
  unmount: async () => {},
  renderTree: async () => ({
    tree: { specVersion: SPEC_VERSION, context: { entries: [] } },
    diagnostics: [],
    iterations: 1,
  }),
});
```

It returns a **factory**, not a live instance — construction is deferred so the parent can pass its shared substrate. That's normally `createApp`'s job via its `compiler` option; driving it yourself means supplying the substrate:

```ts
import { fakeBridges } from "@agentick/compiler/testing";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";

const compiler = myCompiler({
  scopeId: "compiler:demo",
  journal: new MemoryJournal(),
  bus: new LocalEventBus(),
  inbox: new LocalInbox(),
});

const { mountId } = await compiler.mount({
  mountId: "m_1",
  sessionId: "s_1",
  element: null,
  bridges: fakeBridges(),
});
const { tree, iterations } = await compiler.renderTree({ mountId, sessionId: "s_1" });
await compiler.unmount({ mountId });
```

Three callbacks are required. The rest have defined fallbacks, and the one that rejects rather than no-ops does so because a silent empty answer would be worse than a failure:

| Callback         | Required | When omitted            |
| ---------------- | -------- | ----------------------- |
| `mount`          | yes      | —                       |
| `unmount`        | yes      | —                       |
| `renderTree`     | yes      | —                       |
| `rerender`       | no       | resolves, no-op         |
| `renderToString` | no       | rejects as unconfigured |

`mount`, `renderTree`, `unmount`, and `rerender` each run as an operation on the shared harness protocol, so they emit `compiler:command:*` envelopes on the bus and journal themselves. Your callbacks stay pure business logic. `renderToString` delegates directly, without an operation.

A compiler holds no durable state, so it carries no checkpoint callbacks: the `useData` cache refetches on resume, and everything else a tree declares is re-declared by the next render.

`iterations` on the result is how many render passes ran before the tree stabilized. Your `renderTree` reports it; the protocol also carries a maximum-iteration ceiling that raises a diagnostic when a tree never settles.

## Bridges

`InMemoryDataBridge` is the reference `useData` cache, split into primitives a compiler composes into its own async idiom: `peek` reads synchronously, `fetch` starts or joins, `subscribe` observes mutations.

```ts
import { InMemoryDataBridge, InMemoryModelBridge } from "@agentick/compiler";

const data = new InMemoryDataBridge({ onSettled: (key) => scheduleRerender(key) });

if (!data.peek<string>("user:1")) {
  await data.fetch("user:1", async () => loadUser("1"));
}
data.invalidate("user:1");
```

React's `useData` peeks, throws the pending promise when there's nothing cached, and starts the fetch. The render-until-stable loop uses three methods beyond the protocol — `hasPending()` and `pending()` to decide whether to await and retry, and `fetchCount()` to detect a Suspense boundary swallowing the throw. A synchronous fetcher settles in a microtask, so by the time the loop checks `pending()` the count is already zero; the cumulative `fetchCount()` delta is the only reliable signal.

`InMemoryModelBridge` is the live side of `<Model>` — a map from a serializable `modelRef` to a model, structurally the same move as the tool handler resolver. It accepts an adapter or a run-ready model; an adapter is realized through the injected `realize` on its first `resolve`, and the bridge releases what it realized once the entry is replaced or unsubscribed (`releaseRetired`, `close`). A caller's own `RegisteredModel` is never released. `register` returns an unsubscribe that only retires the entry if that exact registration is still live, so a re-register on the same ref isn't clobbered by a stale cleanup. `current()` is the latest live registration — what a render assumes before its step resolves.

## Lifecycle and interception

Two projections into a mount, pointing in opposite directions.

`LifecycleDispatch` is the **push** half: the session forwards command-hook events in, and this fans them out to handlers registered by `useOnTickStart` and friends. Its non-obvious job is catch-up — a component that mounts _during_ a tick registers after tick-start already fired, and would otherwise wait a full tick:

```ts
import { LifecycleDispatch } from "@agentick/compiler";

const dispatch = new LifecycleDispatch();
const off = dispatch.register("tick-start", (event, operation) =>
  console.log("tick", event.tickId),
);

await dispatch.dispatch({ kind: "tick-start", tickId: "t_1", executionId: "e_1" });

// Registered after the dispatch — still receives the active tick-start.
const offLate = dispatch.register("tick-start", (event) => console.log("catch-up", event.tickId));
```

The active event is remembered until tick-end and replayed once per new handler. `execution-start` works the same way. Any other kind is a namespaced `LifecycleCustom` kind and gets **no** catch-up — replay semantics there are the application's call. A handler's second argument is the `OperationCtx` the session projected the event from (`dispatch(event, ctx)`; a detached one when absent).

A handler that throws is caught, logged with its kind, and skipped. It has to be: the tick-start and tick-end forwarders are awaited inside the tick cascade, so a propagated throw would abort the tick, and the rest are fire-and-forget, so one would float as an unhandled rejection.

`CommandInterceptorRegistry` is the **pull** half, and it's storage only. Components register real `Middleware` keyed by op tag (`"ToolDispatch"`); the session queries `collect(command)` at every operation and composes the result around the op body. Because it's a pull issued per operation, a mid-execution mount or unmount is reflected on the next operation with no stale registration. Ordering and composition live in the session — this class holds values and hands back registration-order snapshots.

### Declared observers and interceptors

Function roots and agentick JSX declare what React registers with hooks. Each builder returns a capability node (exempt from placement, like `tool()`). Every handler is `(event, ctx)`: `ctx` is a `TreeHandlerCtx`, the agent context assembled when the event fires (`loop`, `knob`, `history`, `model`, `tools`, …), the slots a tool handler gets (`ctx.decisions`, `ctx.sandbox`, `ctx.state` as `get`/`set`/`update`, …), and the operation's runtime facets (`op`, `sessionId`, `tickId`, `log`, `trace`, `metrics`, `run`), merged flat. Any other member two sources define throws.

```ts
import { guardToolDispatch, onToolEnd, system, timeline, tool } from "agentick";

const Agent = () => [
  system("Answer, then call submit."),
  timeline(),
  tool(Submit),
  onToolEnd((call, ctx) => {
    if (call.name === "submit" && call.outcome === "succeeded") ctx.loop.stopAfterTick("done");
  }),
  guardToolDispatch((call, ctx) =>
    call.name === "delete_account" && !ctx.state?.get("confirmed") ? "veto" : "proceed",
  ),
];
```

```tsx
/** @jsxImportSource agentick */
<OnToolEnd handler={(call, ctx) => …} />
<GuardToolDispatch handler={(call, ctx) => …} />
```

A guard verdict at any tier (app, session or tree) ends the call's `tool-end` with outcome `vetoed`, `deferred` or `replaced`, never `failed`; the call's `tool-start` has already fired.

An extension that dispatches its own `LifecycleCustom` kind gets all three forms from one builder:

```ts
import { componentFrom, defineObserver } from "@agentick/compiler";

interface PhaseChanged extends LifecycleCustom {
  readonly kind: "app:review:phase";
  readonly phase: string;
}

export const onPhaseChanged = defineObserver<PhaseChanged>("app:review:phase");
export const OnPhaseChanged = componentFrom(onPhaseChanged);
```

The React forms come from the same builder: `hookFrom(onPhaseChanged)` and `componentFrom(onPhaseChanged)` from `@agentick/compiler-react`.

| Builder / component                                           | React twin                      |
| ------------------------------------------------------------- | ------------------------------- |
| `onTickStart` … `onError` / `<OnTickStart>` … `<OnError>`     | `useOnTickStart` … `useOnError` |
| `onLifecycleCustom(kind, fn)` / `<OnLifecycleCustom>`         | `useOnLifecycleCustom`          |
| `guardToolDispatch` / `<GuardToolDispatch>`                   | `useGuardToolDispatch`          |
| `transformToolDispatch` / `<TransformToolDispatch>`           | `useTransformToolDispatch`      |
| `transformModelInput` / `<TransformModelInput>`               | `useTransformModelInput`        |
| `commandInterceptor(name, kind, fn)` / `<CommandInterceptor>` | `useCommandInterceptor`         |

A declaration is identified by its structural position in the returned nodes. A render that keeps the position swaps in the new closure; one that drops it (a conditional branch going false) unregisters it; a render that throws changes nothing. Catch-up and error isolation are `LifecycleDispatch`'s, exactly as for the React hooks.

## Prompt-cache stability

The compiler's output _is_ the model input, so byte-stability across ticks is a billing concern. **A static tree must compile to byte-identical input on every tick.** Provider prompt caches key on an exact prefix match, and any drift in the cached prefix silently busts it and re-bills the full prompt.

Keep time-varying content out of the stable prefix — put timestamps, counters, and live state in late positions. In particular, do not inject a date or clock into the system prompt. The framework injects none by default, and that default is load-bearing. Use `CacheBoundary` to declare where the boundary sits rather than relying on incidental prefix stability.

One documented non-defect: `hostId`-derived automatic element ids differ across separate mounts, because the counter is per-process. They never enter the model projection, so the model-facing bytes stay mount-independent — which is what keeps a provider cache warm across processes.

## API

### Host tree

| Export                                                                     | Purpose                                                          |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `HostInstance` / `ElementInstance` / `TextInstance` / `HostType` / `Props` | Node shapes and component identity.                              |
| `createElementInstance` / `createTextInstance`                             | Constructors; strip `key` and `children` from props.             |
| `isElementInstance` / `isTextInstance`                                     | Discriminant guards.                                             |
| `HostScope` / `FormatterScope` / `FormatterBinding`                        | Lexically inherited formatter and path scope.                    |
| `createHostScope` / `rootScope`                                            | Fresh scope, and the library default (formatter id `"default"`). |
| `withFormatter` / `withPath` / `resolveFormatter`                          | Derive a scope; resolve a formatter by purpose.                  |
| `CompilerContainer` / `createContainer`                                    | One host tree root per mount.                                    |

### Collect

| Export                                             | Purpose                                                      |
| -------------------------------------------------- | ------------------------------------------------------------ |
| `collect(input)` → `CollectResult`                 | Walk roots, fold fragments: `{ tree, diagnostics, placed }`. |
| `CollectInput`                                     | `roots`, `registry`, `rootScope`.                            |
| `Contributor` / `CollectContext`                   | The protocol and the per-invocation context.                 |
| `IRFragment` / `NO_FRAGMENTS`                      | The fragment union and an empty return.                      |
| `ContributorRegistry`                              | `register` / `override` / `lookup` / `has` / `size`.         |
| `createBuiltInRegistry()`                          | A registry preloaded with the whole vocabulary.              |
| `Exhausted` / `UnhandledSpecKeys` / `BaseBlockKey` | The compile-time drift gate.                                 |

Individual contributors are exported alongside their props types: `sectionContributor`/`SectionProps`, `messageContributor`/`MessageProps`, `toolContributor`/`ToolProps`, `providerToolContributor`, `resourceContributor`, `outputContributor`, `mcpContributor`, `modelContributor`, `modelDeclarationContributor`, `projectContributor`/`ProjectProps`, the media set (`image`/`document`/`audio`/`video`), the textual set (`textBlock`/`code`/`json`/`xmlBlock`/`csv`/`html`/`reasoning`), the event set (`userAction`/`systemEvent`/`stateChange`), `customBlockContributor`, and `contentPassthroughContributor`.

### Compiler, bridges, dispatch

| Export                                             | Purpose                                                   |
| -------------------------------------------------- | --------------------------------------------------------- |
| `defineCompiler(input)` / `DefineCompilerInput`    | Callback-style factory for a compiler protocol.           |
| `InMemoryDataBridge` / `InMemoryDataBridgeOptions` | Reference `useData` cache.                                |
| `InMemoryModelBridge`                              | Reference per-tick model registry.                        |
| `LifecycleDispatch` / `LifecycleHandlerKind`       | Per-mount lifecycle fan-out with tick/execution catch-up. |
| `CommandInterceptorRegistry`                       | Per-mount interceptor storage, keyed by op tag.           |
| `interceptorCommandTag`                            | The op tag (`ctx.op`) a command's interceptors key on.    |
| `defineObserver(kind)`                             | The builder for observers of a (custom) lifecycle kind.   |
| `componentFrom(builder)`                           | A builder's agentick JSX component.                       |
| `DeclarationTable` / `DeclarationTargets`          | A mount's declarations, reconciled per compile.           |

### `@agentick/compiler/testing`

| Export                                                          | Purpose                                                   |
| --------------------------------------------------------------- | --------------------------------------------------------- |
| `fakeCompiler()`                                                | Pass-through factory; `renderTree` returns an empty tree. |
| `timelineCompiler()`                                            | React-free factory; `renderTree` folds the timeline only. |
| `fakeBridges(options?)` / `FakeBridgesOptions`                  | A protocol-conforming bridge bundle.                      |
| `fakeTimelineHarness` / `fakeKnobsHarness` / `mockStateHarness` | Protocol doubles, no real harness behavior.               |
| `stubLoopBridge` / `stubSessionBridge`                          | Canned loop and session bridges.                          |

> [!WARNING]
> `fakeCompiler()` is for tests orthogonal to rendering — wire paths, session lifecycle, cross-layer integration. Its empty IR satisfies the protocol surface without exercising a renderer, so using it for component output, IR diagnostics, or hook lifecycle produces false-green results. Those need the real compiler from [@agentick/compiler-react](../compiler-react).

`timelineCompiler()` exists for the case between the two: a test driving a REAL model adapter through the REAL loop, where the conversation must actually reach the provider. `fakeCompiler()` renders no messages at all, so every provider request it produces is empty — invisible when a `FakeLanguageModelExecutor` ignores the prompt, false green when the assertion is about the request. It folds message entries off `bridges.timeline` structurally, as `<Timeline />` with no props places them, and contributes nothing else: no sections, tools, or knobs. A test needing one of those needs the real compiler.

The doubles are typed against the protocol interfaces, so a protocol change breaks them at compile time. They are also re-exported from the package root for convenience; prefer the `/testing` subpath in new code.

## Patterns

**The React binding.** [@agentick/compiler-react](../compiler-react) owns the reconciler host config, the JSX runtime, the hooks, the components, and the bridge context (`BridgeProvider` / `useBridges`). It builds host instances and hands them to `collect`.

**Protocol types.** [@agentick/spec](../spec) owns `RenderedTree`, `MessageEntry`, `ToolDeclaration`, every content block, the lifecycle event union, and `CompilerFactory`. Both a contributor and the package producing its props derive from the same spec type, which is what makes spec the single sync point.

**Substrate.** [@agentick/runtime](../runtime) supplies the journal, bus, and inbox a compiler runs its operations on, plus the harness base class behind `defineCompiler`.

**Notifiers.** [@agentick/pubsub](../pubsub) backs the keyed fan-out in the data bridge and the custom-lifecycle dispatch.

## Roadmap & known gaps

- **Inbox dispatch is not wired.** A message delivered to a `defineCompiler` compiler fails with an explicit "not yet wired" error. The callback factory supports commands and lifecycle, not cluster-routed message dispatch.
- **`declarations.tools` carries every mounted tool.** It does not filter to declarations exposed to the model; the executor filters downstream.
- **Lifecycle dispatch is serial.** Handlers are awaited one at a time for deterministic ordering. Parallel dispatch with a configurable join policy is unbuilt.
- **`<format>` validates leniently.** A missing or malformed `formatter` prop passes through with the parent scope and produces no diagnostic, so the mistake is silent.

## Verified by

- `src/__tests__/declarations.spec.tsx` — one registration per position across a thousand renders, the latest closure runs, a conditional branch observes only while it renders, a failed render registers nothing, mid-tick catch-up, the JSX components, release on unmount, `ctx.loop`, the event-time handler `ctx`, and an extension's custom kind through `defineObserver` + `componentFrom`. `function-compiler.spec.ts` pins the operation-member collision. Cross-compiler parity: `packages/agentick/src/__tests__/observers-parity.spec.ts`.

- `src/__tests__/define-compiler.spec.ts` — the factory marker and shape, command delegation across mount → renderTree → unmount, the reject-versus-no-op defaults for every optional callback, `compiler:command:*` envelope emission on the supplied bus, and dep-less construction: `defineCompiler(handlers)` with no substrate mounts on its own local journal/bus/inbox, and two dep-less calls get distinct scopes. Its minimum-required input fixtures run through strict `tsc`, so a protocol change that adds a required field fails to compile here.
- `src/__tests__/contributors.spec.ts` — the full `collect` path (walker → contributors → fold) asserting that props reach the spec value: `<tool>` forwarding `aliases`, `providerOptions`, and `annotations.executedBy`; id, description, and exposure defaulting with child text folded into the description; `provider-tool` folding onto `declarations.providerTools`; the model generation knobs; `mcp`, `resource`, and `output` field forwarding; and the drifted-prop regressions on `csv`, `custom`, and the media blocks.
- `packages/agentick/src/__tests__/blocks-parity.spec.ts` — every block type placed in a section, a message and a timeline render sends one request from React, agentick JSX and a function root; `BLOCK_NOT_NESTABLE` reads the same in all three; `message()` sends what `<Message>` sends; `tag()` sends what a hyphenated JSX tag sends; a non-block object is not a node.
- `src/__tests__/jsx-runtime.spec.tsx` — intrinsics to elements, components resolved at render with `(props, ctx, position)`, keys as node keys (`MissingNodeKey` without one), `component()` factories and builders inside JSX, `<Model>` settings, and the type rejections (unknown tags, components returning non-nodes).
- `src/__tests__/fx-render-tree.spec.ts` — `fx.renderTree` returning a composable Effect rather than a Promise, the plain `renderTree()` as its facade, and both nesting into a single fiber tree.
- `src/__tests__/telemetry-parity.spec.ts` — an interceptor on `compiler:mount` reaching the meter with its operation labels.
- The contributor drift gate is enforced at build time, not by a test: each contributor instantiates `Exhausted<UnhandledSpecKeys<…>>`, so `pnpm typecheck` is the assertion.
- Layer A and B are additionally exercised end-to-end by the React binding's integration suites in [@agentick/compiler-react](../compiler-react), which mount a real host tree and assert the produced IR. Prompt-cache byte-stability is pinned in `packages/app/src/__tests__/prefix-stability.spec.tsx` — a static tree rendering to a byte-identical tree and model input across repeated renders, and a loop run producing an append-only prefix. Cross-package tests live where their dependencies live rather than in this dependency-light base.
