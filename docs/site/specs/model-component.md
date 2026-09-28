# Spec: `<Model>`, and an adapter at every seam

Status: DRAFT 2026-09-28, for Ryan. Implements D-02, F-07, N-20, and the model half of D-18. Amends ADR 56 (slice 1 lands; `ModelDeclaration.parameters` is deleted).
Evidence: `docs/site/research/models.md` A1.1–A1.8, B1, B2, B12, B16. Code read at `feat/v2` @ `db029c01c`.

Paths are relative to `packages/` unless absolute.

---

## 0. Decisions in one screen

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                      | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `<Model>` selects the model **per step (tick)**, not per subtree. It is a leaf: no `children`.                                                                                                                                                                                                                                                                                                                                | A step compiles the whole tree into ONE request. There is no second request a subtree could go to. The IR already holds one `declarations.model`, last-wins in walk order (`compiler/src/collect/collect.ts:399-403`, `:491`). A wrapper form (`<Model>{children}</Model>`, as sketched in models.md B1) would imply scoping the IR cannot honour. A subtree on another model is a delegated child session, which already exists (`ctx.delegation`). |
| 2   | A **`ModelSource`** type in spec: `RegisteredModel \| ModelSources[keyof ModelSources]`. `ModelSources` is an empty seed interface; `@agentick/model` augments it with `language: LanguageModelAdapter`. Every seam takes a `ModelSource`: `createApp`, `createSession`, `send`, `session.model.setModel`, `ModelBridge.register`, `useModelRegistration`, `<Model>`.                                                         | `CreateSessionInput` and `SendInput` live in spec, which cannot import `@agentick/model`. This is the ADR 27 augmentation pattern, and it keeps compiler-react free of `@agentick/model`, so a second compiler needs no model dependency either.                                                                                                                                                                                                     |
| 3   | **The bridge realizes adapters.** `ModelBridge.register(ref, source)` accepts an adapter. The bridge realizes it into a `RegisteredModel` lazily, on first `resolve`, through a `ModelRealizer` that the app injects. The realizer is today's private builder (`app/src/harness.ts:1464-1491`), so the executor gets the app's interceptors (`inheritedInterceptors` + `interceptorParent`) and telemetry (`adoptTelemetry`). | This is the framework primitive. A compiler's `<Model>` registers a value and never touches `MemoryJournal`/`LocalEventBus`/`LocalInbox`. It is the same shape as `SandboxBridge.createHarness({ provider })` (`sandbox/src/react/component.tsx:76`).                                                                                                                                                                                                |
| 4   | **The bridge owns what it realizes.** Replacing or unregistering an adapter entry retires its executor. The session closes retired executors when the execution settles, and closes the rest on session close. A `RegisteredModel` passed in by the caller is never closed.                                                                                                                                                   | Today `setModel(adapter)` builds a harness per call and never closes the old one. Each executor holds an inbox address (`model:<scopeId>`). A knob swap every step would make that leak grow per step.                                                                                                                                                                                                                                               |
| 5   | **One lowercase intrinsic.** `<model>` becomes the host element `<Model>` renders: `{ modelRef?, temperature, maxOutputTokens, topP, frequencyPenalty, presencePenalty, stopSequences, responseFormat, toolChoice, metadata, providerOptions }`. Delete the `<model-declaration>` intrinsic and contributor, `id`/`ref`, `SpecConfig.model`, `ModelSelection`, and `ModelDeclaration.parameters`.                             | Generation settings get one IR channel (`spec-config` → `buildParameters`) instead of two: tree config, plus the `parameters` overlay at `loop-executor/src/harness.ts:1259`. The inert `<model id>` (A1.6) goes away. The lowercase name stops lying, because it now selects the model.                                                                                                                                                             |
| 6   | Generation settings are `<Model>` props. `<Model temperature={0}/>` with no `model` is legal: it tunes whichever model answers the step.                                                                                                                                                                                                                                                                                      | This is D-18. The settings-only form replaces every current lowercase `<model temperature>` use.                                                                                                                                                                                                                                                                                                                                                     |
| 7   | Precedence of the model: **tree > send > session > app > gateway default**.                                                                                                                                                                                                                                                                                                                                                   | Ratified (ADR 56, D-18). The gateway default is `gateway/src/harness.ts:1484-1491`.                                                                                                                                                                                                                                                                                                                                                                  |
| 8   | Delete `send({ modelExecutor, target })`; add `send({ model })`. Add `createSession({ model })`. `createApp({ modelExecutor })` stays for now; see Q3.                                                                                                                                                                                                                                                                        | Ratified. No backcompat.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 9   | Neither declared → `send` **rejects** with the existing `NoModelForExecutionError` (`spec/src/errors/lifecycle.ts:284`). That behaviour is already tested (`app/src/__tests__/run.spec.tsx:63-72`); only the message changes. A declared `<Model>` whose ref does not resolve → new `DeclaredModelUnresolvedError`, where today it silently falls back (`loop-executor/src/harness.ts:1143-1145`).                            | A declared model that gets ignored is the same class of silent failure as B-04.                                                                                                                                                                                                                                                                                                                                                                      |
| 10  | The canonical reasoning knob (A-11) is **follow-up**.                                                                                                                                                                                                                                                                                                                                                                         | Not small: four adapters, an effort→budget table, and Anthropic's `max_tokens > budget_tokens` constraint. About 150 LOC plus tests. See §8.                                                                                                                                                                                                                                                                                                         |

---

## 1. The docs page, as it will read ("Models")

### Name a model

A model is a value. Import a provider package and call its factory:

```ts
import { anthropic } from "@agentick/model-anthropic";
import { openai } from "@agentick/model-openai";

const sonnet = anthropic("claude-sonnet-5");
const mini = openai("gpt-4o-mini");
```

The same value works everywhere a model is accepted.

### In the tree

```tsx
import { createApp, Model, System } from "agentick";
import { Timeline } from "@agentick/timeline/react";

function Agent() {
  return (
    <>
      <Model model={sonnet} temperature={0.2} />
      <System>Be terse.</System>
      <Timeline />
    </>
  );
}

const app = await createApp(<Agent />); // no model option needed
```

`<Model>` applies to the step being rendered. Render it anywhere in the tree; if several render, the last one in tree order wins, and you get a `MULTIPLE_MODEL_DECLARATIONS` warning.

Leave out `model` to tune whichever model answers:

```tsx
<Model temperature={0} maxOutputTokens={1024} />
```

Props: `model`, `temperature`, `maxOutputTokens`, `topP`, `frequencyPenalty`, `presencePenalty`, `stopSequences`, `responseFormat`, `toolChoice`, `providerOptions`. Each adapter translates the canonical settings and drops the ones its provider lacks. `providerOptions` is passed through per provider and wins over the canonical mapping.

### Change it with state

The tree re-renders before every step, so the model is state like anything else:

```tsx
const fast = openai("gpt-4o-mini");
const deep = anthropic("claude-opus-5-5");

function Agent() {
  const [hard] = useKnob("hard_problem", false, {
    description: "Set when the task needs deeper reasoning",
  });
  return (
    <>
      <Model model={hard ? deep : fast} />
      <System>Solve the user's problem.</System>
      <Timeline />
    </>
  );
}
```

The step in which the model sets `hard_problem` runs on `fast`. The next step renders with `hard === true` and runs on `deep`.

> **Define adapters once.** `anthropic("…")` called inside a component makes a new value every render. That still works, but each value gets its own executor, so every step builds one and releases it. Define adapters at module scope or in `useMemo`.

### Per session, per send

```ts
const session = await app.createSession({ model: mini });
await session.model.setModel(sonnet); // later sends use sonnet
await session.send({ messages, model: mini }); // this send only
```

### Which one answers

| Declared by                                            | Scope                            | Wins over        |
| ------------------------------------------------------ | -------------------------------- | ---------------- |
| `<Model model>` in the tree                            | the step                         | everything below |
| `send({ model })`                                      | one send                         | session, app     |
| `createSession({ model })`, `session.model.setModel()` | the session                      | app              |
| `createApp({ model })`                                 | every session                    | gateway default  |
| gateway `modelDefaults.model`                          | every hosted app that names none | —                |

A tree `<Model model>` shadows `send({ model })`. If callers should choose, pass the model to the component as a prop (`<Agent model={…}/>` and `<Model model={props.model ?? fast}/>`). When a tree model shadows an explicit send model, the session logs `MODEL_SHADOWED` once.

If nothing declares a model, `send` rejects with `NoModelForExecutionError`.

### Interceptors apply to every model

App hooks (`createApp({ hooks })`, `app.use`/`guard`), session hooks (`session.model.use`/`guard`), tree hooks (`useOnModelGenerateStart`) and telemetry all reach the model that answers the step, wherever it was declared. A cost ceiling is an app-level guard on the model call, and a tree-declared model can't escape it.

### Switching providers mid-conversation

Changing the model changes the provider's cache and the dialect your history is replayed in.

- **Prompt cache.** Provider caches are per model. The first step on a new model reads the whole prefix uncached, and on Anthropic that step pays the cache-write premium again for any `<Section cache>` boundary. Switching back within the provider's cache lifetime hits again. A knob that flips every step pays this every step. Prefer sticky switches, made at turn boundaries.
- **Reasoning blocks.** Signed reasoning from one provider can't be replayed to another. Each adapter replays only reasoning signed in its own namespace and drops the rest, so the new model does not see the old model's hidden reasoning. The visible conversation and tool calls carry over.
- **Cache boundaries** (`<Section cache>`) are honoured by the native Anthropic adapter only. The others ignore them.

### One call, no app

```ts
import { generate } from "@agentick/model";
const result = await generate({ model: mini, messages });
```

`generate` doesn't pass through app interceptors (models.md B18).

### Without JSX (D-17 tab)

A compiler exposes `<Model>` with two calls: register the value on the model bridge, and emit the `model` host element with the returned ref.

```ts
const unregister = bridges.models.register(ref, deep); // realized with the app's interceptors
emit("model", { modelRef: ref, temperature: 0.2 }); // one host element; collect() does the rest
```

---

## 2. The framework primitive

### 2.1 spec (`spec/src/protocol/hook-bridges.ts`)

```ts
/** Seed. Model packages add their adapter type: `@agentick/model` adds `language`. */
export interface ModelSources {}

/** Anything a seam accepts as "the model". */
export type ModelSource = RegisteredModel | ModelSources[keyof ModelSources];

export function isRegisteredModel(source: unknown): source is RegisteredModel;

/** A realized model plus the release its owner calls when it is superseded. */
export interface RealizedModel extends RegisteredModel {
  release(): Promise<void>;
}
export type ModelRealizer = (source: Exclude<ModelSource, RegisteredModel>) => RealizedModel;

export interface ModelBridge {
  register(modelRef: string, source: ModelSource): Unsubscribe;
  resolve(modelRef: string): RegisteredModel | undefined;
}
```

- `ModelBridge.unregister(ref)` is deleted. Only its own implementation calls it, and unregistering by ref can drop another registrant's entry. The `Unsubscribe` is the one way.
- With no augmentation loaded, `ModelSource` collapses to `RegisteredModel`. Any program that imports an adapter loads `@agentick/model`'s declarations, and with them the augmentation. `@agentick/model/src/augment.ts` needs `export {}` (the ambient-module shadow trap).
- `SendInput`: delete `modelExecutor` and `target`; add `model?: ModelSource`. `CreateSessionInput`: add `model?: ModelSource`.
- The wire needs no change. `session/send` forwards named fields only (`gateway/src/wire/session-extension.ts:121`), so an adapter, which carries credentials, never crosses.

### 2.2 compiler: `InMemoryModelBridge` (`compiler/src/bridges/in-memory-model-bridge.ts`)

```ts
new InMemoryModelBridge({ realize?: ModelRealizer })
```

| Operation               | Behaviour                                                                                                                                                                                                                        |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `register(ref, source)` | Stores `{ source, realized?: RealizedModel }`. If the ref already held a _different_ source, that entry retires. Returns an identity-checked unsubscribe (today's rule, `:27-33`) that retires the entry.                        |
| `resolve(ref)`          | A `RegisteredModel` source is returned as-is. An adapter source is realized once, on first resolve, and cached on the entry. No `realize` → throws `ModelRealizerMissingError` (a rename of `ModelExecutorBuilderMissingError`). |
| `current()`             | The most recently registered live entry, realized. The session uses it for render-time facts (§2.4).                                                                                                                             |
| `releaseRetired()`      | Awaits `release()` on retired realized entries. The session calls it when an execution settles.                                                                                                                                  |
| `close()`               | Releases everything the bridge realized.                                                                                                                                                                                         |

Realization is lazy (on resolve, not on register) so that renders which never reach a model call don't build executors. Examples are the mount render and the tool-sync re-render at `loop-executor/src/harness.ts:1114-1120`.

Retirement is deferred to `releaseRetired`. A swap is a re-registration inside a render's effects, and closing synchronously there would race an in-flight `reflect()` on the same session.

### 2.3 compiler: one `model` contributor (`compiler/src/collect/contributors/model.ts`)

Props: `{ modelRef?: string } & GenerationSettings & { providerOptions?: ProviderOptions }`, where `GenerationSettings` is an exported alias of `SpecConfig`, which holds only generation settings once `model` is deleted from it.

It emits up to three fragments, all of which exist today:

- `model-declaration` when `modelRef` is set;
- `spec-config` for the settings;
- `provider-options`.

`collect()` keeps last-wins, and adds a warning diagnostic when a second `model-declaration` arrives in one render: `MULTIPLE_MODEL_DECLARATIONS`, naming both scope paths. Settings from several `<Model>` merge key by key, last wins, which is today's `spec-config` rule (`collect.ts:506`).

### 2.4 session

- `session-bridges.ts:344`: `new InMemoryModelBridge({ realize: options.realizeModel })`.
- **Per-send model.** `input.model` is realized through `options.realizeModel` (or used as-is if it is a `RegisteredModel`) and becomes `modelExecutorForCall`/`targetForCall`. It is released when the execution settles. It does not go through the bridge, so `current()` stays tree-only.
- **Session default.** `createSession({ model })` and `setModel(adapter)` normalize through the same realizer before the `session:set-model` command (the veto path is unchanged, `model-facade.ts:216`). When a realized default is replaced, it is released after the command commits.
- **One cascade for out-of-tick paths.** Today `reflect` (`harness.ts:1712`), `project` (`:1798`), `prepareRequest` (`:1813`) and `previewRenderContext` (`:1764`) read only `modelFacade.current`. On a tree-only app, compaction and titling therefore throw `NoModelForExecutionError`. Add one private `effectiveModel(sendModel?) = bridges.models.current() ?? sendModel ?? modelFacade.current` and use it in all four.
- **Render facts.** `resolveRenderContext` (`:3730-3762`) projects `activeModel`/`contextInfo` from `effectiveModel(sendModel)` instead of `targetForCall`. Mount renders and flushes effects before the first send (`compiler-react/src/harness/compiler-harness.ts:567-573`), so a tree-only app sees its model from the first render. A swap shows one render late: the render that declares the new model still sees the old one. Making that exact stays ADR 56 slice 2.
- **Streaming default.** `:3593-3596` derives the capability default from the send/session executor, so on a model-less app `streamForCall` is `false` and a tree-declared model never streams. Pass `input.stream ?? this.defaultStreaming` through. The loop already gates per tick on `tickModelExecutor`/`tickTarget` (`loop-executor/src/harness.ts:1300-1303`). This deletes `capabilityStreamDefault`.
- **Shadow warning.** If the tick's IR model resolves while `input.model` was set, log `MODEL_SHADOWED` once per session through `ctx.log`.
- Execution settle and `session.close()` call `bridges.models.releaseRetired()`, then `close()`.

### 2.5 loop-executor (`loop-executor/src/harness.ts:1122-1154`)

- If a `modelDecl` is present and resolves to `undefined`, fail with `DeclaredModelUnresolvedError({ modelRef })` instead of falling back.
- A throw from `resolveModel` (`ModelRealizerMissingError`, or an adapter factory error) fails the execution typed.
- Delete `...modelDecl?.parameters` from the config overlay (`:1259`) and the slice-1 TODO (`:1131-1136`).

### 2.6 app (`app/src/harness.ts`)

- `buildModelExecutor` becomes `realizeModel: ModelRealizer`. It returns `{ modelExecutor, target, release: () => modelExecutor.close() }`.
- It is **always** injected. The BYO-`modelExecutor` opt-out (`:1465`) is deleted, because realizing an adapter needs only the substrate, which every app has. `ModelRealizerMissingError` then survives only for `defineSession` without an app.
- `createSessionBody` (`:3085-3090`) realizes `input.model` when present and passes it as the session default. Otherwise it passes the app default, as today.
- Unchanged: the construction-time `model` wrap (`:1377-1390`) and the telemetry late-bind (`:1706-1709`). The realizer binds telemetry itself (`:1485`).

### 2.7 Lifecycle summary

| Event                               | What happens                                                                                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Mount render                        | `<Model>` effect → `register(ref, adapter)`. Nothing is realized.                                                                             |
| Tick N render                       | Effects flush synchronously (`compiler-harness.ts:926-928`). The loop reads `declarations.model` → `resolve` → realized once → the step runs. |
| Re-render, same adapter value       | No effect re-run. Same executor.                                                                                                              |
| Re-render, new adapter value (knob) | Effect cleanup retires the old entry; the new entry is registered. The next resolve realizes it. The old executor is released at settle.      |
| Unmount `<Model>`                   | Unsubscribe → retired. The next step falls back to send/session/app.                                                                          |
| Session close                       | `releaseRetired()` then `close()`.                                                                                                            |

---

## 3. React wrapper (compiler-react)

```ts
// hooks/use-model-registration.ts
export function useModelRegistration(
  source?: ModelSource,
  settings?: GenerationSettings & { providerOptions?: ProviderOptions },
): React.ReactElement {
  const bridge = useModelBridge();
  const [modelRef] = React.useState(generateId); // @agentick/utils
  React.useEffect(() => {
    if (!bridge || source === undefined) return;
    return bridge.register(modelRef, source);
  }, [bridge, modelRef, source]);
  return React.createElement("model", {
    ...settings,
    ...(source !== undefined ? { modelRef } : {}),
  });
}

// components/model.tsx
export type ModelProps = GenerationSettings & {
  readonly model?: ModelSource;
  readonly providerOptions?: ProviderOptions;
  readonly children?: never;
};
export function Model({ model, ...settings }: ModelProps): React.ReactElement {
  return useModelRegistration(model, settings);
}
```

- The ref is generated per component instance, so the caller no longer names it. A `hard ? deep : fast` ternary keeps the same fiber and the same ref, and the effect re-registers. The IR keeps the same `modelRef` across a swap. The tick's `provider`/`modelId` stamps (`loop-executor/src/harness.ts:1433-1435`) record which model answered.
- A missing bridge (stub bridges) registers nothing. The IR still declares the ref, so the loop fails with `DeclaredModelUnresolvedError` rather than silently using the app model.
- `jsx-intrinsics.ts:157-185`: the `model` intrinsic types `modelRef?` + settings + `toolChoice`, which is untyped today although the contributor forwards it. Delete `id`, `ref` and `"model-declaration"`.
- Export `Model`, `ModelProps` and `GenerationSettings` from `@agentick/compiler-react`. The metapackage re-exports them when F-01 lands.

---

## 4. Changes by package

LOC is net source, excluding tests and docs. Estimates.

| Package / file                                             | Change                                                                                                                                                                                                                                                                       | LOC     |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| **spec** `protocol/hook-bridges.ts`                        | `ModelSources`, `ModelSource`, `isRegisteredModel`, `RealizedModel`, `ModelRealizer`; `register(ref, source)`; delete `unregister`; rewrite the `models?` doc (`:82-97`)                                                                                                     | +30 −20 |
| spec `protocol/session-harness.ts:334-346`                 | `SendInput`: delete `modelExecutor`, `target`; add `model?: ModelSource`                                                                                                                                                                                                     | +6 −14  |
| spec `protocol/app-harness.ts:56`                          | `CreateSessionInput.model?: ModelSource`                                                                                                                                                                                                                                     | +6      |
| spec `data/declarations.ts:771-790`                        | delete `ModelDeclaration.parameters`                                                                                                                                                                                                                                         | −4      |
| spec `data/rendered-tree.ts:45-74`                         | delete `ModelSelection`, `SpecConfig.model`; `data/index.ts:13` export; README `:524` provisional note                                                                                                                                                                       | −15     |
| spec `errors/lifecycle.ts:284-320`                         | new `NoModelForExecutionError` message (names `createApp`/`createSession`/`send({ model })`/`<Model>`); rename to `ModelRealizerMissingError`; add `DeclaredModelUnresolvedError`                                                                                            | +18 −8  |
| spec `protocol/loop-executor.ts:200-227, 349, 659-679`     | doc only (drop "parameters", `send({ modelExecutor })`)                                                                                                                                                                                                                      | ±10     |
| **model** `src/augment.ts` (new), `index.ts`               | `ModelSources.language: LanguageModelAdapter`; `export {}`                                                                                                                                                                                                                   | +10     |
| **compiler** `bridges/in-memory-model-bridge.ts`           | realize, own, retire, `current`, `releaseRetired`, `close`                                                                                                                                                                                                                   | +50 −15 |
| compiler `collect/contributors/model.ts`                   | absorbs `modelRef`; drops `id`/`ref`/`ModelSelection`                                                                                                                                                                                                                        | +12 −18 |
| compiler `collect/contributors/model-declaration.ts`       | **delete**; unregister in `built-ins.ts`                                                                                                                                                                                                                                     | −57     |
| compiler `collect/collect.ts:399-403, 491`                 | `MULTIPLE_MODEL_DECLARATIONS` diagnostic                                                                                                                                                                                                                                     | +12     |
| compiler `testing/fake-bridges.ts:337`                     | fake follows new `ModelBridge`                                                                                                                                                                                                                                               | ±5      |
| compiler `index.ts`                                        | export `ModelRealizer` re-export if used                                                                                                                                                                                                                                     | +1      |
| **compiler-react** `react/hooks/use-model-registration.ts` | new signature (§3); 35-line docblock → one line                                                                                                                                                                                                                              | +15 −45 |
| compiler-react `react/components/model.tsx` (new)          | `Model`                                                                                                                                                                                                                                                                      | +15     |
| compiler-react `react/jsx-intrinsics.ts:153-185`           | one `model` intrinsic                                                                                                                                                                                                                                                        | +3 −14  |
| compiler-react `index.ts:88`, `react/hooks/index.ts:33`    | exports                                                                                                                                                                                                                                                                      | +3      |
| **loop-executor** `src/harness.ts:1122-1154, 1247-1260`    | unresolved → typed failure; delete `parameters` overlay and TODOs                                                                                                                                                                                                            | +5 −20  |
| **session** `src/session-bridges.ts:134-138, 344`          | bridge with realizer                                                                                                                                                                                                                                                         | +3 −2   |
| session `src/harness.ts:401-412`                           | `buildModelExecutor` → `realizeModel: ModelRealizer`; `model?: ModelSource` option                                                                                                                                                                                           | +4 −6   |
| session `src/harness.ts:3576-3596, 3697-3761`              | per-send `model`; stream default delegated; `effectiveModel` in render context; shadow log; release at settle                                                                                                                                                                | +30 −25 |
| session `src/harness.ts:1712-1820`                         | `effectiveModel` in `reflect`/`project`/`prepareRequest`/`previewRenderContext`                                                                                                                                                                                              | +12 −8  |
| session `src/harness.ts:3234-3260`                         | `session:set-model` releases a replaced realized default                                                                                                                                                                                                                     | +6      |
| session `src/model-facade.ts`                              | `setModel(source: ModelSource)`; builder → realizer; docblocks trimmed                                                                                                                                                                                                       | +5 −30  |
| session `src/define-session.ts:543-560`                    | error rename                                                                                                                                                                                                                                                                 | ±2      |
| **app** `src/harness.ts:1009-1011, 1457-1491`              | `realizeModel` always injected, returns `release`                                                                                                                                                                                                                            | +6 −8   |
| app `src/harness.ts:3085-3090`                             | realize `CreateSessionInput.model`                                                                                                                                                                                                                                           | +6      |
| app `src/harness.ts:364-393`                               | `model` option doc (drop "per-tick `<Model>`" futures)                                                                                                                                                                                                                       | ±6      |
| **model-anthropic** `src/anthropic-adapter.ts:904-921`     | replay `thinking` only when `providerOptions.anthropic.signature` or `redactedData` is present; otherwise drop (like OpenAI `:723` and Google `:1023`)                                                                                                                       | +4 −2   |
| model-anthropic `src/anthropic-adapter.ts:429, 529-534`    | capture `signature_delta` in stream state; reconstruct with it (§6.3, a separate bug found here)                                                                                                                                                                             | +12 −2  |
| model-{anthropic,openai,google,ai-sdk} adapter JSDoc       | "`modelExecutor:` slot" → "`model:`" (`ai-sdk-adapter.ts:187`, `anthropic-adapter.ts:249`, `google-adapter.ts:235`, `openai-adapter.ts:262`); `<model providerOptions>` → `<Model providerOptions>` (`anthropic-adapter.ts:186`, `google-adapter.ts:176`, openai equivalent) | ±12     |
| **gateway**                                                | none. `harness.ts:1486-1491` keeps its `model`/`modelExecutor` check (Q3).                                                                                                                                                                                                   | 0       |

**Source total ≈ +270 / −330.** Tests ≈ +450 / −170.

### 4.1 Every current call site

**`useModelRegistration`**. Source: `compiler-react/src/react/hooks/use-model-registration.ts:43`, `hooks/index.ts:33`, `index.ts:88`. Comments: `session/src/harness.ts:3756`, `session/src/session-bridges.ts:134`, `loop-executor/src/harness.ts:1133`, `compiler/src/testing/fake-bridges.ts:337`, `compiler/src/bridges/in-memory-model-bridge.ts:13`, `compiler/src/collect/contributors/model-declaration.ts:7`, `spec/src/protocol/hook-bridges.ts:92`, `compiler-react/src/react/jsx-intrinsics.ts:178`. Tests: `compiler-react/src/__tests__/model-registration.spec.tsx:49,83,106` (rewrite), `session/src/__tests__/model-bridge.spec.tsx:120` (migrate to `<Model model={registered}>`). Docs: `compiler-react/README.md:622-626, 674`, `docs/site/INVENTORY.md:75`.

**`RegisteredModel`**. Source: `spec/src/protocol/hook-bridges.ts:577-598`, `spec/src/protocol/loop-executor.ts:47,216,679`, `spec/src/data/declarations.ts:771`, `spec/src/errors/lifecycle.ts:307,320`, `compiler/src/bridges/in-memory-model-bridge.ts:21-40`, `compiler-react/src/react/hooks/use-model-registration.ts:39-45`, `loop-executor/src/harness.ts:1125`, `session/src/harness.ts:83,407,412,1645`, `session/src/model-facade.ts` (16 sites, `:59-236`), `session/src/define-session.ts:94,544,555`, `app/src/harness.ts:161,1010,1466`. Tests: `session/src/__tests__/model-facade.spec.ts`, `define-session-model-handle.spec.ts`, `model-bridge.spec.tsx`, `compiler-react/src/__tests__/model-registration.spec.tsx`, `app/src/__tests__/set-model.spec.tsx`, `loop-executor/src/__tests__/cost-stamping.spec.ts`. The type survives, so most of these are doc or signature edits.

**`modelExecutor`** (371 lines in 157 files, workspace-wide). By role:

| Role                                                       | Sites                                                                                                                                                                                                     | Change                         |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `SendInput.modelExecutor` (per-send)                       | `spec/src/protocol/session-harness.ts:341`; consumed `session/src/harness.ts:3580`; test `app/src/__tests__/set-model.spec.tsx:134-149`; docs `session/README.md:263`, `spec/src/errors/lifecycle.ts:292` | **delete** → `send({ model })` |
| `SetModelInput.modelExecutor` (session command)            | `session/src/model-facade.ts:73`, `session/src/harness.ts:3259`                                                                                                                                           | unchanged                      |
| `SessionHarnessOptions.modelExecutor` (app→session wiring) | `session/src/harness.ts:401,750,1195-1206`, `app/src/harness.ts:3085`, `session/src/testing/kill-resume-acceptance.ts:296`, `spec-conformance/src/session-harness.ts:24,79,348`                           | unchanged                      |
| `RunExecutionInput.modelExecutor` (loop)                   | `spec/src/protocol/loop-executor.ts:226,659`, `loop-executor/src/harness.ts:550,837,1144`, `loop-executor/src/define-loop.ts:21,25`, `spec-conformance/src/loop-executor.ts` (4)                          | unchanged                      |
| `createApp({ modelExecutor })` (BYO engine)                | `app/src/harness.ts:293-297,383-393,992,1359-1423,1465`, `gateway/src/harness.ts:1486-1488`, and ~140 test files using `FakeLanguageModelExecutor`                                                        | unchanged in this change (Q3)  |
| Adapter JSDoc naming the wrong slot                        | 4 adapter files (above)                                                                                                                                                                                   | fix                            |

**Lowercase `<model>` / `model-declaration` / `parameters`**. `session/src/__tests__/structured-send.spec.ts:141-162` (`createElement("model", { responseFormat })` still valid as settings-only), `compiler-react/src/__tests__/collect.spec.tsx:207-218` (drop the `id` assertion), `compiler/src/__tests__/contributors.spec.ts:121` (drop `by-id`), `loop-executor/src/__tests__/response-format-overlay.spec.ts:86-121` (the `parameters` cases: rewrite as tree-config vs send, or delete, since the second channel is gone), `loop-executor/src/__tests__/cost-stamping.spec.ts:113-125` (declares `{ modelRef }`, unaffected), `spec/src/__tests__/rendered-tree.spec.ts:221-223` (delete), `model-anthropic/src/__tests__/anthropic-executor.spec.ts:1266`, `model-google/src/__tests__/google-executor.spec.ts:788` (titles only).

**Docs to correct in the same PR.** `/Users/ryan/Documents/agentick/CLAUDE.md` "Model selection" (it says the `<Model>` sugar is deferred); ADR 56 status and §Deferred(1); `compiler-react/README.md`; `session/README.md:186,234,263`; `app/README.md`; `model-anthropic/README.md:188`, `model-google/README.md:224`, model-openai README (the `<model providerOptions>` precedence rows); `docs/site/INVENTORY.md:75,98`; `docs/site/HOME.md:78` review note. Then regenerate `website/api`.

---

## 5. Tests

All at the adopter's entry point: `createApp` from `@agentick/app/react`, adapters from `scriptedAdapter`, and `FakeLanguageModelExecutor` wrapped as a `RegisteredModel` only where a tool call must be scripted (B10). New file `app/src/__tests__/model-component.spec.tsx` unless noted.

1. `a tree-declared <Model> answers on an app created with no model`
2. `neither tree, send, session nor app declares a model: send rejects with NoModelForExecutionError naming <Model>` (extends `run.spec.tsx:63`; it goes through `createSession().send`)
3. `tree beats send beats session beats app` (four scripted adapters with distinct replies; peel one layer per case)
4. `a gateway model default answers only when the app names none` (confirms the existing path still holds under the new precedence; `gateway/src/__tests__/model-family-defaults.spec.ts` style)
5. `a knob set by the model swaps the provider on the next step of the same execution` (step 1: fake executor scripts `set_knob hard_problem=true`; step 2's `provider` stamp is the deep adapter's)
6. `a knob set between sends swaps the model on the next send`
7. `app interceptors fire for the tree-declared model` (`createApp({ hooks: { onBeforeModelGenerateStream } })` and `app.use` both record the tree adapter's provider)
8. `session.model.use persists across a tree-declared swap`
9. `telemetry spans carry the tree-declared model id` (telemetry spec rig)
10. `a tree-only app streams by default` (regression for §2.4 streaming)
11. `useActiveModel and useContextInfo see the tree-declared model on the first render of a model-less app`
12. `session.reflect and dry-run projection use the tree-declared model`
13. `a swapped-out adapter's executor is released when the execution settles` (spy on `release`; inbox address freed)
14. `an adapter created inline every render still answers and leaks no executors`
15. `<Model temperature> without model tunes the app model` (assert `parameters.temperature` at the executor input)
16. `two <Model model> in one render: the last wins with a MULTIPLE_MODEL_DECLARATIONS warning`
17. `a declared <Model> with no bridge fails with DeclaredModelUnresolvedError` (session test, stub bridges)
18. `send({ model }) runs one send on that adapter and releases it` (replaces `set-model.spec.tsx:134`)
19. `createSession({ model }) sets the session default`
20. `a tree model shadowing an explicit send model logs MODEL_SHADOWED once`
21. `compiler`: `the model contributor emits model-declaration, spec-config and provider-options from one element`; `InMemoryModelBridge realizes an adapter once, on first resolve`; `retires on replace and unsubscribe, never releases a caller-owned RegisteredModel`; `throws ModelRealizerMissingError without a realizer`
22. `model` (type test): `ModelSource accepts a LanguageModelAdapter once @agentick/model is loaded` (`expectTypeOf`)
23. `model-anthropic`: `a reasoning part without an anthropic signature is dropped, not sent as unsigned thinking`; `streamed thinking keeps its signature through reconstructRaw`

---

## 6. Switching providers: caching and foreign blocks (what the code does today)

### 6.1 Prompt cache

- The framework keeps no cache of its own. Provider caches are keyed by model and exact prefix, so a swap is a cold prefix on the new model. Whether a switch back hits depends on the provider's lifetime: Anthropic 5 min default or 1 h opt-in (high confidence); OpenAI automatic caching is documented at minutes of inactivity (moderate).
- Cache boundaries: only native Anthropic declares `explicit` (`model-anthropic/src/anthropic-adapter.ts:285-290`). OpenAI, Google and ai-sdk decline them (`model/src/cache-support.ts`). Per-block `providerMetadata.anthropic.cacheControl` is read only by Anthropic. Moving boundary blocks to another provider is harmless.
- Cost: knob flapping on Anthropic pays the cache-write premium on every flip. Cost stamping already uses the tick's resolved target (`loop-executor/src/harness.ts:1397-1435`), so the cost is at least attributed to the right model.

### 6.2 Reasoning and signatures, by adapter

| Block already in the timeline                                      | → Anthropic                                          | → OpenAI (Chat)                       | → Google                                | → ai-sdk                                                                                                                                                   |
| ------------------------------------------------------------------ | ---------------------------------------------------- | ------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic signed thinking (`providerMetadata.anthropic.signature`) | replayed (`:904-921`)                                | dropped (`openai-adapter.ts:723-725`) | dropped (`google-adapter.ts:1023-1026`) | passed as a `reasoning` part with `providerOptions.anthropic` (`ai-sdk-adapter.ts:701-704`); what the underlying AI SDK provider does with it: **unknown** |
| Reasoning from another provider (no anthropic signature)           | **sent as `thinking` with `signature: ""`** (`:919`) | dropped                               | dropped                                 | passed through                                                                                                                                             |
| Google `thoughtSignature` on `tool_use`                            | ignored (reads own namespace)                        | ignored                               | replayed (`:1028-1043`)                 | passed via `providerOptions`                                                                                                                               |
| `tool_use` produced by another provider, in the current turn       | —                                                    | —                                     | sent without `thoughtSignature`         | —                                                                                                                                                          |

Consequences:

- **Anthropic after any other provider, with thinking on:** an unsigned `thinking` block with an empty signature. I believe Anthropic rejects an invalid signature in a replayed thinking block (moderate confidence). The fix in §4 drops unsigned reasoning, which matches the "adapters read only their own namespace" rule the other adapters already follow.
- **Gemini 3 after another provider, mid tool loop:** function calls in the current turn arrive without `thoughtSignature`. I believe Gemini 3 validates signatures on the current turn's function calls, and Google documents a placeholder signature for conversations migrated from other models (moderate confidence on both; not verified live). Unknown whether Gemini 2.5 cares. See Q5.
- The shape of the visible conversation (text, tool calls, tool results) is canonical and replays on every adapter.

### 6.3 A separate bug found here: streamed Anthropic thinking loses its signature

`mapChunk` ignores `signature_delta` (`anthropic-adapter.ts:429`) and `reconstructRaw` writes `signature: ""` (`:533`). `normalize` then drops the empty signature (`:1421`), so a **streamed** thinking block, which is the default path, never round-trips. The only signature test is non-streaming (`model-anthropic/src/__tests__/multimodal-projection.spec.ts:79`). Confidence is high on the code path. The live impact (a 400 on the next tool-loop step with thinking on) is moderate confidence. It is fixed in §4 because a model swap back to Anthropic depends on it, but it is a standalone bug and could ship first.

---

## 7. Open questions for Ryan

**Q1. Tree beats send: eval matrices.** `defineEval(...).matrix({ model: [...] })` sets the model at `createApp` (`eval` README). An agent that declares `<Model model>` in its tree silently ignores the matrix axis, because the tree wins. **Recommend:** keep the ratified precedence. Document that agents taking a model axis receive it as a prop (`<Model model={props.model ?? fast}/>`). Make eval pass the axis as an agent prop when the agent declares a `model` prop. Estimate 20 LOC in eval; a separate change.

**Q2. `MULTIPLE_MODEL_DECLARATIONS`: warning or error?** A library component that declares its own model inside an app's tree collides with the app's `<Model>`. **Recommend a warning** with last-wins. An error would make composition brittle, and the ternary idiom produces exactly one declaration anyway.

**Q3. Delete `createApp({ modelExecutor, target })` and `ExecutorFactory` (TODO #151)?** This change would carry `RegisteredModel` as the BYO form on `model`. **Recommend:** yes, but in a follow-up after B10 (`scriptedAdapter` scripts tool calls). About 140 test files use `modelExecutor: fake`, and most of them exist only because the text-only `scriptedAdapter` can't script a tool call. Migrating them twice is waste.

**Q4. Delete `session.model.setTarget`?** It is the session-level twin of the deleted `send({ target })`: a modelId change is `setModel(openai("gpt-4o-mini"))`. **Recommend delete** (−25 LOC). It also has the ai-sdk trap: a `target.modelId` swap does nothing on `aisdk` (`ai-sdk-adapter.ts:228`).

**Q5. Gemini 3 foreign function calls.** Emit Google's documented placeholder `thoughtSignature` for `tool_use` blocks with no google signature, or leave them unsigned? **Recommend:** verify live first (one smoke call), then add the placeholder in the Google adapter only if the call 400s. It is a provider quirk and belongs in the adapter ("wire constraints live at the wire").

**Q6. Should `spawn`/`fork` take `model`?** A delegated child with its own agent tree can declare `<Model>`. `SpawnInput` (`spec/src/protocol/session-harness.ts:1354`) has no `model`. **Recommend** adding `model?: ModelSource` to `SpawnInput` in the delegation follow-up, not here. Whether `fork` inherits the parent's _session default_ today: **unknown**, not checked.

**Q7. Per-step executor cost for inline adapters.** An inline `anthropic("…")` in render builds and releases one executor per step. The cost of `LanguageModelExecutor` construction (inbox registration, journal scope) is **unknown**; not measured. **Recommend:** ship as specified (it is correct), measure in test 14, and add a dev warning only if construction shows up.

---

## 8. Follow-ups (not in this change)

- **A-11 `reasoning={{ effort }}`**: a `<Model>` prop plus a `SpecConfig.reasoning` field, translated per adapter. Anthropic: `thinking.budget_tokens` from an effort table, with `max_tokens` raised above the budget. OpenAI: `reasoning_effort`. Google: `thinkingConfig`. ai-sdk: per-provider `providerOptions`. `providerOptions` still wins. About 150 LOC plus four adapter tests.
- **ADR 56 slice 2**: exact `activeModel` for the render that declares a swap (render → resolve → re-render convergence).
- **Named models over the wire**: `send({ model: "fast" })` resolving an app-registered name, so wire clients can choose a model without an adapter crossing. No consumer yet.
- `createApp({ modelExecutor })` removal (Q3), `setTarget` removal (Q4), `SpawnInput.model` (Q6).
