# The function runtime: prior art and a model for all three compilers

Status: research, no code changed. Written 2026-09-30 against `feat/crossings` (working tree, including the uncommitted `Owner` change to `command-runner.ts`).

Confidence tags: **high** = read in primary source or our code; **moderate** = well known, not re-read today; **low** = inference; **unknown** = could not verify.

## 1. The problem

An agent is rendered before every model call. The render produces a tree; the tree compiles to one model request. Part of that tree is content (placed where the root puts it) and part is declarations (tools, knobs, the model, observers, interceptors) that count wherever they appear.

Today a render also _writes_. `ctx.knob(id, initial)` starts a guarded command that registers the knob (`packages/knobs/src/harness.ts:326-334`), and `ctx.state(key, initial)` starts a guarded command that seeds the value (`packages/state/src/harness.ts:235-242`). `knobs()` later in the same tree reads what is registered right then (`packages/knobs/src/knobs-node.ts:15-16`). That only worked while a command's first synchronous step ran inside the call. Since commands run on the harness `Owner`, which forks with `immediate: false` (`packages/utils/src/crossings/owner.ts:252`, `packages/runtime/src/substrate/command-runner.ts`, working tree), the write lands after the render. So the first render lists no knobs, has no `knob_set` tool, and the placement check misses the knob. `packages/knobs/src/__tests__/placement.spec.ts:13` fails on the working tree today for exactly this reason (**high**, run 2026-09-30). The end-to-end parity test (`packages/app/src/__tests__/render-rule-context.spec.tsx:181`) still passes, most likely because the session renders more than once around a tick (for example `renderPreview`, `packages/session/src/harness.ts:1824`) and the extra render hides the lag (**moderate**, I did not trace which render).

The root cause is not timing. Render has side effects, and a sibling reads those effects in the same pass. Every mature UI runtime forbids this or builds a phase for it.

## 2. What the runtime is today

| Concern                            | Function compiler                                                                                                                                                                                                                               | React compiler                                                                                                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Render                             | `root(ctx, props)` may be async (`packages/spec/src/data/agent-node.ts:12-15`); components (`deferred.resolve`) are sync (`agent-node.ts:45`); one synchronous `materialize` walk in tree order (`packages/compiler/src/materialize.ts:39-113`) | react-reconciler, render repeated until the data bridge has nothing pending (`packages/compiler-react/src/harness/compiler-harness.ts:94-161`)                |
| Commit                             | `HostRender.commit` runs after compile succeeds: `PositionTable.commit` + `DeclarationTable.commit` (`packages/compiler/src/function/function-compiler.ts:66-73`, `packages/compiler/src/harness/base-compiler-harness.ts:376-378`)             | `flushPassiveEffects` after every render pass, not after compile (`compiler-harness.ts:196-199`)                                                              |
| Declarations as data               | tools: `tool()` returns an element; handler attaches at commit (`packages/tool/src/tool-node.ts:37-49`). Observers and interceptors: `DeclarationNode`s collected by position (`packages/compiler/src/declarations.ts:59-75`, `194-229`)        | the same, through hooks and components                                                                                                                        |
| Declarations as render-time writes | `ctx.knob` (async guarded command), `ctx.state` seeding (async guarded command), `model()` (sync, idempotent `models.register` in resolve, `packages/compiler/src/nodes.ts:89-107`)                                                             | `useKnob` calls the same `ctx.knob` (`packages/knobs/src/react/use-knob.ts:58`)                                                                               |
| Aggregation                        | `knobs()` reads `ctx.bridges.knobs.list()` when its node is reached                                                                                                                                                                             | `<Knobs />` reads `knobs.list()` through `useSyncExternalStore` (`packages/knobs/src/react/knobs.tsx:62-71`)                                                  |
| Async data                         | await in the root only; no async in components                                                                                                                                                                                                  | `useData` throws a Promise, the harness awaits `InMemoryDataBridge.pending()` and renders again (`packages/compiler-react/src/react/hooks/use-data.ts:26-38`) |
| Identity                           | `PositionTable` keyed by explicit `key` only, one flat map per mount (`materialize.ts:147-200`); `DeclarationTable` keyed by structural path (`materialize.ts:61-104`)                                                                          | fiber identity (type + position + sibling key)                                                                                                                |
| Release                            | tools, observers, interceptors, `model()` release when a render stops returning them. Knob descriptors are never released: `descriptors` only grows, there is no unregister (`knobs/src/harness.ts`, **high**, grepped)                         | effect cleanups                                                                                                                                               |
| Change detection                   | none; pull before every model call                                                                                                                                                                                                              | React scheduling, but renders are driven by the harness, not by `setState`                                                                                    |

Three findings fall out of the table before any prior art:

1. Tools already follow the right model. `tool()` is a description returned from render and attached at commit. Knobs and state seeding are the outliers.
2. A knob declared by a component that stops rendering stays in the knobs section forever. That breaks the render rule ("only what you declare reaches the model") independently of the timing bug (**high**).
3. The React knobs test that covers "section + `knob_set` in one render" runs against `stubKnobsHarness` (`packages/knobs/src/__tests__/integration-with-compiler.spec.tsx:296-335`), so it proves nothing about when the real registration lands (**high**).

---

## Q1. Render purity versus effects

### Prior art

- **React.** Render must be pure: same inputs, same JSX, no changing of objects that existed before the call. Mutating objects created during this render is fine ([Keeping components pure](https://react.dev/learn/keeping-components-pure), **high**). Side effects go in event handlers, or in effects that run after commit. A component may set its _own_ state during render, and React throws that output away and renders it again, but "Calling the `set` function of _another_ component during rendering is an error" ([useState](https://react.dev/reference/react/useState), **high**). That second rule is our bug: a child writes to a store that a sibling reads in the same render.
- **Elm.** `view` is pure. `update` returns `(Model, Cmd Msg)`, and the runtime runs the commands. Programs describe effects and never perform them ([Elm guide: effects](https://guide.elm-lang.org/effects/), **high**).
- **Jetpack Compose.** "Composables should ideally be side-effect free" because recompositions can run in any order or be discarded. `SideEffect` runs "after every successful recomposition", and "it is incorrect to perform an effect before a successful recomposition is guaranteed". There are also `LaunchedEffect` (suspending work tied to a key), `DisposableEffect` (with cleanup) and `rememberUpdatedState` (the latest value inside a long-lived effect) ([Side-effects in Compose](https://developer.android.com/develop/ui/compose/side-effects), **high**).
- **SwiftUI.** `body` is a computed description. Effects attach through modifiers (`onAppear`, `task`, `onChange`) that run after the view is in the hierarchy (**moderate**, not re-read today).
- **React Server Components** are the closest analogy to our situation. Each request renders once with no client state, async components are allowed, and the render must not mutate the world. Request-scoped memoization uses `cache` ([Server Components](https://react.dev/reference/rsc/server-components), [cache](https://react.dev/reference/react/cache), **moderate**).

### Trade-offs

A pure render with an effects phase costs one idea (the phase boundary) and pays three times. A discarded render leaves nothing behind: our renders are discarded when compile throws (`HostRender.commit` runs only after compile), when the React loop retries, and when the session renders a preview. The same render is repeatable, which prompt caching needs. And the order of effects is fixed after the tree is known, so no sibling depends on who ran first.

Render-time writes are cheaper to write and fail in exactly the ways we see: writes from discarded renders, writes that are never released, and reads that depend on when an async step finishes.

### Today

The tree already follows Compose's model for tools, observers and interceptors: collect during render, apply in `commit`. Knobs and state seeding break it. `model()` breaks it in a harmless way, because `models.register` under a kept ref is idempotent (`packages/compiler/src/bridges/in-memory-model-bridge.ts:32-39`), but it is still a render-time write.

### Recommendation (confidence: high)

**Render writes nothing outside its own output.** "Declare a knob" is a value the render emits, like `tool()`. The harness applies it at commit.

- `ctx.knob(id, initial, options)` returns `stored(id) ?? initial` and records `{ id, descriptor }` into a buffer owned by this render. That buffer is local mutation of something the render created, which React's rule allows.
- `ctx.state(key, initial)` returns `stored(key) ?? initial` and seeds nothing. Knobs already carry `defaultValue` on the descriptor, so writing the default into the store buys nothing a read-through default doesn't give. The only thing lost is a store row for a value nobody has set. The same holds for state if "absent" and "initial" read the same, which `readState` already assumes (`state/src/harness.ts:236-241`).
- Commit applies the declaration diff to the knobs harness synchronously (add, update, release) and emits the descriptor change events that wire clients consume.

This removes every async step from render-for-declarations. Async then exists only for data (Q3).

---

## Q2. A child declares, an ancestor or sibling aggregates

### Prior art

- **SwiftUI `PreferenceKey`.** "A named value produced by a view. A view with multiple children automatically combines its values for a given preference into a single value visible to its ancestors." The combining is `reduce(value:nextValue:)`. It is read with `onPreferenceChange`, `overlayPreferenceValue` and `backgroundPreferenceValue`, and changed with `transformPreference` ([PreferenceKey](https://developer.apple.com/documentation/swiftui/preferencekey), **high**). `overlayPreferenceValue` is the closest precedent to `<Knobs />`: content whose body is a function of values declared anywhere below. Reading a preference to drive state (`onPreferenceChange` → `@State`) causes a second update, and SwiftUI warns when that fails to converge within a frame (**low**, from memory of the runtime warning text, not verified).
- **Angular content queries.** A parent queries the elements projected into it. The results are signals, and decorator queries are only available from `ngAfterContentInit`, a phase after content is built ([Queries](https://angular.dev/guide/components/queries), **high**).
- **Flutter.** `InheritedWidget` flows down only. Values flow up through `Notification.dispatch` to ancestor `NotificationListener`s ([Notification](https://api.flutter.dev/flutter/widgets/Notification-class.html), **high**), but that is event-time and not part of build. Layout-dependent aggregation uses a second build (`LayoutBuilder`) (**moderate**).
- **Compose.** `CompositionLocal` flows down only. Up-flow at build time goes through layout (`ParentDataModifier`), or through `SubcomposeLayout`, which composes some children, measures them, then composes others that depend on the result (**moderate**).
- **React.** There is no first-class upward channel. React 16 briefly had experimental "call/return" fibers for exactly this and removed them (**moderate**). Userland "descendants" and collection patterns register through context in layout effects and pay an extra render (**moderate**).
- **Solid.** The `children()` helper lets a parent resolve its children and inspect the result (**moderate**). That only works when the aggregator wraps the declarers.

### Trade-offs

There are two families. **Second-pass reduce** (SwiftUI preferences, Angular after-content, Compose subcomposition) is order-independent and deterministic, and costs a phase. **Registration through effects plus re-render** (React userland) needs no framework support, but costs a render and is only as correct as its convergence. Our `<Knobs />` is a third, worse variant: read-at-visit, with no second pass. It depends on tree order (a knob declared after `<Knobs />` is missing) and on timing (a knob whose registration hasn't landed is missing).

### Today

The collect pipeline already does second-pass reduce for tools. Tool elements anywhere in the tree end up in `tree.declarations.tools`. The placement check is also a post-render reduce (`base-compiler-harness.ts:409`), but it reads harness state instead of the render's declarations, which is why it fails in `placement.spec.ts`.

### Recommendation (confidence: high on the shape, moderate on the details)

Make `knobs()` a **preference reader**, resolved after the whole tree is known:

1. Render records knob declarations (Q1) with their position.
2. `knobs()` / `<Knobs />` emits a placeholder element (`project{ projectionKey: "knobs", render }`) and reads nothing.
3. A collect contributor fills the placeholder from `reduce(committed out-of-tree knobs, this render's declarations)`. Out-of-tree knobs are the parent layer and value-only cells; declarations in tree order win by id. The `knob_set` tool is part of the placeholder's output.
4. The placement check reads the same reduced set.

That makes `<Knobs />` order-independent, removes `useSyncExternalStore` from `knobs.tsx`, and lets the three compilers share one implementation, because the placeholder and contributor are compiler-neutral. It is also the generic primitive. `definePreference({ key, reduce })` plus `preference(key, value)` and a placeholder reader is what any "list what was declared elsewhere" feature needs: a tool catalog section, a skills index, resource lists. Build it for knobs first. Generalize when a second consumer shows up.

There is one constraint to decide (Q5 and the open questions). When two positions declare the same knob id with different descriptors, the reduce must report the conflict as a `KNOB_REDECLARED` diagnostic rather than silently pick one.

---

## Q3. Async data in render

### Prior art

- **React `use(promise)` + Suspense.** The component suspends while the Promise is pending, and a Suspense boundary shows a fallback. The Promise must be cached: "Promises created during render are recreated on every render" ([use](https://react.dev/reference/react/use), **high**). On the server, Server Components can be `async` functions that are simply awaited (**moderate**).
- **Solid `createResource(source?, fetcher)`.** The states are `unresolved`, `pending`, `ready`, `refreshing` and `errored`, and resources integrate with Suspense ([createResource](https://docs.solidjs.com/reference/basic-reactivity/create-resource), **high**).
- **Vue.** A top-level `await` in `<script setup>` makes the component an async dependency of `<Suspense>`. Suspense is still marked experimental ([Suspense](https://vuejs.org/guide/built-ins/suspense.html), **high**).
- **Svelte 5 `await` in markup** (experimental, `compilerOptions.experimental.async`, since 5.36). State changes that feed an `await` "will not be reflected in the UI until the asynchronous work has completed, so that the UI is not left in an inconsistent state". `settled()` resolves when the pending work is done ([await expressions](https://svelte.dev/docs/svelte/await-expressions), **high**).
- **Angular `resource({ params, loader })`.** Signal params, a loader with an `abortSignal`, and the statuses `idle`, `loading`, `reloading`, `resolved`, `error` and `local` ([resource](https://angular.dev/guide/signals/resource), **high** on the API, **unknown** on current stability status).
- **Qwik** serializes state, listeners and component boundaries into HTML so the client resumes without re-running render ([Resumable](https://qwik.dev/docs/concepts/resumable/), **high**). That applies to us only as an idea: our checkpointing is already the analogue.

### Trade-offs

Every browser framework needs a _fallback_ story because it must paint something now. We never paint partial output. A model request with a loading placeholder in it is a wrong request that also poisons the cache. So the right semantics are Svelte's and RSC's: the output waits until all async work in the render has settled. The throw-and-retry mechanism (React `use`, our `useData`) exists only because React can't await inside render. It re-runs every component above the pending read on every retry. That is harmless for us but wasteful, and it is why the React harness needs `maxIterations` and a Suspense warning (`compiler-harness.ts:48`, `210-219`).

### Today

The function root is already async. Components are sync, so a function component can't fetch at all except through the root. React uses `useData` with render-until-stable.

### Recommendation (confidence: moderate-high)

- **Function compiler: make `materialize` async and let `deferred.resolve` return a Promise.** Resolve siblings concurrently and assemble the output in structural order, never in completion order, so the result is deterministic whatever the timing. This is the RSC model, and it costs about one `Promise.all` per child list.
- Keep `DataBridge` as the cache (React's `cache`): `ctx.data(key, fetcher, options)` = `peek` → value, or `await fetch`. The keyed cache is what makes a re-render reuse results rather than refetch, which `use()` also requires.
- **React compiler: keep `useData` + render-until-stable**, hoisting the loop condition into the base harness (see the synthesis) so both compilers report `await-timeout` and `max-iterations` the same way.
- Never await a guarded command inside render. After Q1 no declaration needs one.

---

## Q4. Change detection: when to re-render

### Prior art

- **Fine-grained read tracking.** Solid signals (components run once, and effects re-run on the signals they read), Preact signals, Svelte 5 runes, Vue's Proxy tracking (component render is an effect, followed by a VDOM diff), MobX derivations and reactions, Angular signals ([Solid reactivity](https://docs.solidjs.com/concepts/intro-to-reactivity), [Vue reactivity in depth](https://vuejs.org/guide/extras/reactivity-in-depth.html), [Angular signals](https://angular.dev/guide/signals), [MobX](https://mobx.js.org/understanding-reactivity.html), **moderate**: canonical, not re-read today).
- **Compose snapshots.** State reads and writes are observed per snapshot (`readObserver` / `writeObserver`), and mutable snapshots are isolated until `apply` ([Snapshot](https://developer.android.com/reference/kotlin/androidx/compose/runtime/snapshots/Snapshot), **high**). A recomposition therefore knows exactly which state it read.
- **React.** `setState` schedules a re-render of the subtree. External stores go through `useSyncExternalStore`, whose snapshot must be immutable or cached. If the store changes during a non-blocking transition, React re-renders from scratch as blocking ([useSyncExternalStore](https://react.dev/reference/react/useSyncExternalStore), **high**).
- **Dirty checking.** AngularJS digest, and Angular with zone.js: re-check every binding after any async event. Angular is moving to signals and zoneless (**moderate**).
- **Incremental computation.** Jane Street Incremental: a graph with explicit `stabilize` and cutoffs ([Introducing Incremental](https://blog.janestreet.com/introducing-incremental/), **high**). Adapton: demand-driven, recomputing only what an observer demands ([PLDI 2014](http://matthewhammer.org/adapton/adapton-pldi2014.pdf), **high** on the paper's claims). Salsa (rust-analyzer, rustc): pure queries record their reads, and if a re-executed query produces the same value its dependents are not recomputed ("backdating") ([rustc dev guide: salsa](https://rustc-dev-guide.rust-lang.org/queries/salsa.html), **high**).

### Trade-offs

Fine-grained reactivity pays for itself when updates are frequent and the output is large and expensive to patch (the DOM). Our renders are pulled once per model call, which is seconds of latency and cents of cost. A full render of a few hundred nodes is far cheaper than that (**low**: no benchmark, order of magnitude only). A signals graph would add a scheduler, glitch-freedom concerns and ownership of computations, and would buy nothing for request construction.

What _does_ matter here is different from UIs:

1. **Convergence within one render.** Does the output depend on something the render itself caused? Q1 removes the main source.
2. **Knowing what changed in the output.** The prompt cache is prefix-keyed, and the order is tools, then system, then messages (**high**, Anthropic prompt caching docs). A changed tools block (for example `knob_set` appearing on the second render) invalidates everything after it. Salsa and Incremental's "cutoff" corresponds to "which prefix segment first differs from the last request".
3. **Push to UIs.** This is already solved with per-key notify on `View` (`packages/store/src/view.ts:263-279`) and channels.

### Today

Pull-only for the model. React internally schedules, but the harness drives each render.

### Recommendation (confidence: moderate)

- **No reactive graph for rendering.** Full re-render per pull stays.
- **Record reads per render** by wrapping `View.getSync` / `hasSync` reads in a render-scoped recorder while the render runs. Use it for two things only: (a) the convergence loop in the synthesis (re-render only if a commit wrote a key this render read), and (b) a development diagnostic naming the store keys behind a changed prefix segment.
- **Emit a cache-stability diagnostic**: the first differing segment between consecutive requests (tools / system / message index), in the spirit of Salsa's backdating. That turns "order by volatility" from advice into something measured. It belongs next to the formatter pass, not in the compiler core.

---

## Q5. Identity across renders

### Prior art

- **React.** Identity is component type plus position among siblings, and a `key` replaces the position among siblings. Hook state is identified by call order within a component, hence the rules of hooks (**high**).
- **Compose.** Identity is call-site identity (positional memoization, provided by a compiler plugin) plus `key(...)` for repeated call sites. `remember` is tied to that position. Skipping requires stable parameters that compare equal with `equals()` ([Lifecycle of composables](https://developer.android.com/develop/ui/compose/lifecycle), **high**).
- **Solid.** The owner tree, created by execution: a component's computations belong to the owner that ran it, and `createRoot` makes a detached owner ([createRoot](https://docs.solidjs.com/reference/reactive-utilities/create-root), **high**).

### Trade-offs

Call-site identity needs a compiler transform, which we don't have for plain functions. Hook-order identity needs rules that a function API has no reason to impose. Structural path plus an explicit key among siblings needs neither, and is what React does at the element level.

### Today

There are two schemes, and they disagree:

- `PositionTable` identity is the explicit `key` alone, in one flat map per mount (`materialize.ts:152-172`). Two `model()` nodes share the key `"model"`, and two `tool(X)` nodes share `tool:X`. That is deliberate for tools (one registration per name) but accidental for anything else. A keyless deferred that calls `keep` throws `MissingNodeKey`.
- `DeclarationTable` identity is the structural path of array indices and node names (`materialize.ts:61-104`). `cond && x` keeps its slot because `false` occupies the index, so this behaves like React without keys.
- Knobs have a third identity: the global id, with no position at all.

### Recommendation (confidence: moderate-high)

- **One positional identity:** `parentPath / (key ?? index) : name`. A key replaces the index among siblings and is scoped to the parent, not the mount. `PositionTable` and `DeclarationTable` both key by it. `keep(create)` gains an optional sub-key (`keep("registration", create)`) so a component can hold more than one slot without hook-order rules.
- **Named declarations stay named.** A knob id, a tool name and a model ref are _names in a namespace_, not positions. The position owns the declaration (for release, Q6); the name is what the reduce (Q2) merges on. Tools deduplicate by name today through a global key. Moving them to a position-owned plus name-reduced model makes "two positions declare `tool:X`" an explicit reduce rule (last in tree order wins, with a diagnostic when the definitions differ) rather than a key collision.

---

## Q6. Ownership and cleanup of what a render creates

### Prior art

- **Solid.** `onCleanup` "registers a cleanup function on the current reactive scope", and it runs when the scope is disposed _or re-runs_ ([onCleanup](https://docs.solidjs.com/reference/lifecycle/on-cleanup), **high**). `createRoot` owns everything created inside it until `dispose()`.
- **React.** Effect cleanup runs before the next run of the same effect and on unmount. StrictMode runs an extra setup, cleanup, setup cycle to prove cleanups are complete ([StrictMode](https://react.dev/reference/react/StrictMode), **high**).
- **Compose.** `DisposableEffect(key) { …; onDispose { … } }`, disposed when the key changes or the composable leaves the composition ([Side-effects](https://developer.android.com/develop/ui/compose/side-effects), **high**).

### Trade-offs

An owner tree gives each position an owner. A flat diff table (what we have) gives each position an `Unsubscribe`. For a tree that re-renders from scratch and diffs at commit, the flat table is enough and cheaper. Nested owners earn their cost only when sub-computations re-run independently, as in Solid, and we don't do that (Q4).

### Today

- Tools, observers, interceptors and `model()` release when a render stops returning them (`materialize.ts:178-191`, `declarations.ts:203-222`).
- Knob descriptors are never released. The knob harness has no unregister, so the knobs section is a monotone history of every knob ever declared. That is a bug under the render rule, separate from the timing bug (**high**).
- The mount releases everything in `release` → `releaseAll` (`function-compiler.ts:80-83`). The compiler harness's new `Owner` (`packages/utils/src/crossings/owner.ts`) owns async work, but nothing ties a mount's release to it.

### Recommendation (confidence: high on knobs, moderate on the Owner wiring)

- **Every declaration is owned by a position**, and commit's diff releases vanished positions. Knob descriptors move into the commit diff: add on appear, update in place, release on vanish. The _value_ (the store row) is not released. Knob values are session state and outlive the declaration, just as `rememberSaveable` state outlives a composable (**moderate** on the analogy). If two positions declare one id, the descriptor lives while at least one does.
- **The mount is a child of the compiler harness `Owner`.** Mount-level async work (data fetches started by render, commit-time commands if any remain) runs on it, and `unmount` closes it. Positions don't get their own `Owner`s: a per-position Effect scope is overhead with no consumer. `Unsubscribe` per position is the right grain.

---

## Q7. Determinism and purity checks

### Prior art

- **React StrictMode** double-invokes component bodies, `useState` / `useMemo` / `useReducer` initializers and updaters, and runs setup → cleanup → setup for effects and ref callbacks, because "React assumes that every component you write is a pure function" ([StrictMode](https://react.dev/reference/react/StrictMode), **high**).
- **Angular NG0100.** "Angular performs an additional check after each change detection run, to ensure the bindings haven't changed", in development only ([NG0100](https://angular.dev/errors/NG0100), **high**). It catches exactly our pattern: a child altering what a parent already rendered.
- **Compose stability.** Skipping is sound only for parameters whose `equals` is stable, and `@Stable` is a promise the developer makes (**high**, lifecycle docs above).
- **Salsa** relies on queries being deterministic for backdating to be sound (**moderate**: the guide implies it, and the excerpt read today doesn't state it verbatim).

### Trade-offs

Double-rendering in a DOM framework costs real time. For us a render is cheap and produces a comparable value (the request), so the check is precise. We can compare outputs exactly, not just re-run the code and hope side effects show.

### Today

There is no purity check. Cross-compiler parity tests (`render-rule-context.spec.tsx` `runBoth`) check that the compilers agree, not that any one of them is deterministic.

### Recommendation (confidence: high)

- **A development "render twice" check** in the base harness: render, compile, render again with the same inputs, and compare the `RenderedTree`. A mismatch emits a `RENDER_NOT_IDEMPOTENT` diagnostic naming the first differing path. This is StrictMode's intent with Angular's precision.
- **A render-phase guard.** While `materialize` or a React render is on the stack, any harness command invocation logs `RENDER_SIDE_EFFECT` in development. After Q1 there should be none, and this keeps it that way.
- Run both checks in the parity suite, so all three compilers are held to them.

---

## Synthesis: the smallest runtime all three compilers share

### The model

One `renderTree` is five phases. The base harness owns phases 2–5; a compiler owns phase 1.

1. **Render (pure, may await data).** The compiler turns the root into host instances. Reads go through a render-scoped read recorder. `ctx.knob`, `ctx.state`, `tool()`, `model()`, observers and interceptors _record declarations_ into a render-owned `DeclarationSet` keyed by position (Q5), with an optional name. Async is allowed for data only. The Function compiler awaits (async `materialize`); React throws and retries through `useData`. Render starts no command.
2. **Settle.** If data is pending, await it and render again (the shared render-until-stable loop, hoisted from `compiler-harness.ts:114-146`), bounded by `maxIterations` and `awaitTimeoutMs`. The Function compiler usually settles in one pass because it awaits inline.
3. **Reduce.** Collect runs. Placeholder readers (`knobs()`, the placement check) fill from `reduce(committed out-of-tree entries, this render's declarations)` in tree order (Q2).
4. **Compile.** Placement check, then the formatter pass (unchanged).
5. **Commit (synchronous, only if 1–4 succeeded).** Diff the `DeclarationSet` against the committed table: attach new positions, swap handlers on kept ones, release vanished ones. Harnesses receive plain synchronous apply calls (`knobs.applyDeclarations(diff)`), not guarded commands. Change events for wire clients fire here.

Development only: a purity pass (render twice, compare) and the render-phase command guard (Q7).

**The invariant this buys:** the request sent to the model is a pure function of committed state plus fetched data. A discarded render leaves nothing behind. Declaration order never depends on timing.

### What it replaces

- `void this.register(…)` in `ctx.knob` and `void this.set(…)` in `ctx.state`. Knob and state render reads become read-through defaults.
- The `knobs()` deferred that reads live harness state, and the `useSyncExternalStore` snapshot in `knobs.tsx`, both replaced by one placeholder element plus a collect contributor.
- The knob `register` command as the render path. It can stay as a wire and host verb for out-of-tree knobs (open question 1).
- The React-only render-until-stable loop, which moves to the base harness.
- `PositionTable`'s mount-global keys, and the second identity scheme in `DeclarationTable`.
- The render-time `models.register` in `model()`, which becomes a commit attachment like `tool()`.

### What it costs

Rough, **low** confidence:

| Piece                                                                                              | Production LOC | Notes                                                                |
| -------------------------------------------------------------------------------------------------- | -------------- | -------------------------------------------------------------------- |
| `DeclarationSet` + position identity unification                                                   | +120 / −60     | `materialize.ts`, `declarations.ts`, spec `NodePosition`             |
| Knobs: read-through `ctx.knob`, commit-applied descriptors with release, placeholder + contributor | +150 / −120    | deletes `knobs-node.ts` body and most of `KnobsImpl`'s snapshot code |
| State: drop seed-on-read                                                                           | −10            | behavior change: `state:list` no longer shows untouched defaults     |
| Async `materialize` + `ctx.data`                                                                   | +60            | spec change: `resolve` may return a Promise                          |
| Hoist settle loop to base                                                                          | +60 / −70      | `compiler-harness.ts` shrinks                                        |
| Purity pass + render-phase guard                                                                   | +60            | development only                                                     |
| Tests (real harnesses, not stubs; parity for all five invariants)                                  | +400           | replaces the stub-based knobs render test                            |

That comes to a net of roughly +300 production LOC, touching spec, compiler, compiler-react, knobs, state, tool and the agentick metapackage exports.

### The strongest argument against building it

**The immediate bug has a ten-line fix, and the model may be solving a problem only knobs have.** Knob registration does not need to be a guarded command. Tools are not guarded at registration either; they are guarded at dispatch. If `ctx.knob` writes the descriptor synchronously (the `descriptors` map and `view.notify` are already synchronous, `knobs/src/harness.ts:609-623`) and stops seeding the store, the timing bug disappears without a new phase, and `placement.spec.ts` goes green. Add an unregister-by-position through the existing `DeclarationTable` and the leak is gone too. The whole five-phase model is then only needed for order-independence (a knob declared after `<Knobs />`), and "place `<Knobs />` last" already covers that, since order-by-volatility asks for it anyway.

The second-strongest argument is **dropping or freezing the Function compiler.** React already has a real reconciler, scheduling and effects. Every new capability pays a parity tax across three compilers. The Function compiler's distinct value is a dependency-free, synchronous-to-read root for adopters who don't want React. That value is real, but it doesn't require a runtime with async components, preferences and purity passes. A deliberately small Function compiler with documented limits (no async components; aggregators must come after declarers) is a defensible product.

My position is to build the model anyway, in slices (**moderate**). The ten-line fix still leaves render writing to harnesses, so the class of bug returns with the next `ctx.x` a harness contributes (`ctx.state` has it today, and `model()` has a milder form). The model's core — declarations as render output, applied at commit, reduced for readers — is what tools already do. So most of the "new runtime" is making knobs and state conform to the existing tool pattern and hoisting shared pieces into the base, not inventing machinery. Async components and the purity pass are separable and can wait.

Suggested order: (1) knobs and state conform (Q1, Q6), which fixes the failing test and the leak; (2) the placeholder reduce for knobs (Q2); (3) identity unification (Q5); (4) async `materialize` (Q3); (5) development purity checks (Q7).

## Open questions for the owner

1. **Is knob registration meant to be guardable?** It is a guarded command today. If an adopter must be able to veto a knob from reaching the model, the veto has to run before compile, which brings back an async phase between render and compile (a reconcile step with its own re-render loop). My recommendation is no: veto in the tree (the tree narrows trust) or guard `knobs:set`, as tools guard dispatch rather than registration.
2. **Knob order in the section: tree order or first-registration order?** Tree order is a pure function of the render (this proposal). First-registration order is history-dependent but appends new knobs at the end, which is kinder to the prompt-cache prefix. The knobs section is placed last, so the difference is small.
3. **Should `ctx.state(key, initial)` stop seeding?** It changes what `state:list` returns over the wire: untouched defaults disappear.
4. **Same knob id, different descriptors at two positions:** diagnostic and last-in-tree-order wins, or a hard render error?
5. **Async function components (spec change to `AgentDeferred.resolve`):** in scope for v2.0, or after?
6. **Generic `definePreference`:** build it now for knobs only, or wait for a second consumer (the absorption rule says wait)?

## Sources

- React: [Keeping components pure](https://react.dev/learn/keeping-components-pure) · [useState](https://react.dev/reference/react/useState) · [useSyncExternalStore](https://react.dev/reference/react/useSyncExternalStore) · [use](https://react.dev/reference/react/use) · [StrictMode](https://react.dev/reference/react/StrictMode) · [Server Components](https://react.dev/reference/rsc/server-components) · [cache](https://react.dev/reference/react/cache)
- Elm: [Commands and subscriptions](https://guide.elm-lang.org/effects/)
- Compose: [Side-effects](https://developer.android.com/develop/ui/compose/side-effects) · [Lifecycle](https://developer.android.com/develop/ui/compose/lifecycle) · [Snapshot](https://developer.android.com/reference/kotlin/androidx/compose/runtime/snapshots/Snapshot)
- SwiftUI: [PreferenceKey](https://developer.apple.com/documentation/swiftui/preferencekey)
- Angular: [Queries](https://angular.dev/guide/components/queries) · [resource](https://angular.dev/guide/signals/resource) · [NG0100](https://angular.dev/errors/NG0100) · [Signals](https://angular.dev/guide/signals)
- Flutter: [Notification](https://api.flutter.dev/flutter/widgets/Notification-class.html)
- Solid: [createRoot](https://docs.solidjs.com/reference/reactive-utilities/create-root) · [onCleanup](https://docs.solidjs.com/reference/lifecycle/on-cleanup) · [createResource](https://docs.solidjs.com/reference/basic-reactivity/create-resource)
- Vue: [Suspense](https://vuejs.org/guide/built-ins/suspense.html) · Svelte: [await expressions](https://svelte.dev/docs/svelte/await-expressions) · Qwik: [Resumable](https://qwik.dev/docs/concepts/resumable/)
- Incremental computation: [Jane Street Incremental](https://blog.janestreet.com/introducing-incremental/) · [Adapton, PLDI 2014](http://matthewhammer.org/adapton/adapton-pldi2014.pdf) · [Salsa in the rustc dev guide](https://rustc-dev-guide.rust-lang.org/queries/salsa.html)
