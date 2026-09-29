# Inventory — app / session / execution-customization layer

Repo `/Users/ryan/Documents/agentick`, branch `feat/v2` @ `db029c01c`. Read-only: no repo file touched (`git status` identical to session start).

**Method.** Source + tests as evidence. Every claim marked _verified_ was executed in a scratchpad harness that symlinks the workspace packages (`scratchpad/hw/`: `hello.tsx`, `real.tsx`, `real2.tsx`, `stream.tsx`, `features.tsx`, `late.tsx`, `resume.tsx`, `deleg.tsx`, `reflect.tsx`, `surfaces.tsx`, `gen.ts`, `noclose.tsx`) via `tsx` (runtime) and `tsc --noEmit` (strict, `jsx: react-jsx`). Also ran 13 relevant spec files from the repo root: **142/142 pass** (delegation, run, fork, set-model, hooks-cascade, session-residency, structured-send, branching, reflect, tool-executor confirm, stop-on-tools, gates, extended-surface).

---

## 0. Ground facts the docs site must internalize

### 0.1 `packages/agentick/` — what it actually is

**A v1 leftover, not a stub and not the planned bundle.** It is untracked residue — `git ls-files packages/agentick` is empty. Contents:

- `.turbo/turbo-typecheck.log` — log header reads `agentick@0.15.3 typecheck` (the **v1** version).
- `tsconfig.build.tsbuildinfo` — 625 file names, all pointing at v1 sources (`../shared/src/block-types.ts`, `../shared/src/tools.ts`, …).
- `node_modules/@agentick/` — empty dangling directories.
- No `package.json`, no `src/`.

The tracked v1 metapackage was deleted in `3ad40ba98` ("remove v1 from feat/v2"). Its last `src/index.ts` was `export * from "@agentick/core"; export * from "@agentick/agent"; export * from "@agentick/guardrails";` at version `0.15.3`. Safe to `rm -rf` (it's gitignored build output); it is **not** an install path.

### 0.2 No v2 metapackage exists; one is PLANNED

CLAUDE.md's "the metapackage (`agentick`) bundles the built-ins" describes the plan, not the code. The root `package.json` is named `agentick` but is `private: true` (workspace root). On public npm, `agentick@0.15.4` is **v1**.

### 0.3 v2 packages are not on public npm

`registry.npmjs.org/@agentick/{app,compiler-react,model-openai,session}` → 404. Positive control `@agentick/core` → `latest: 0.15.4` (v1). Versions are `1.0.0-next.218` on the "next" lane (memory: CodeArtifact is the consumption target). **Every README `npm install @agentick/…` line is unexecutable publicly today.**

### 0.4 How built-ins are actually bundled today

Not by a metapackage — by **`@agentick/session`'s dependencies**: gates, knobs, state, timeline, tasks, elicitation, resources, tool, tool-executor, loop-executor, model-executor, store, pubsub. `@agentick/app` adds cluster, completions, credentials. So `createApp` gets all built-in _harnesses_, but the adopter still imports each package's _React surface_ (`@agentick/timeline/react`, `@agentick/knobs/react`, …) individually.

### 0.5 Versioning gaps (moderate confidence on consequences)

Not in `pnpm-workspace.yaml` versioning groups: `@agentick/completions` (a runtime **dependency of `@agentick/app`**), `@agentick/model-typesafe`, `@agentick/model-chatjimmy`. completions' version still reads `next.218`, so whether it publishes depends on `publish.mjs` behavior — **unknown**. If it doesn't, `@agentick/app` is uninstallable from a registry.

---

## A) INVENTORY

`model` in examples = any adapter (`openai(...)`, `anthropic(...)`, or `scriptedAdapter(...)` from `@agentick/model/testing`). All imports verified against package index exports.

### A1. `createApp` (React entry)

- Builds the app — substrate, compiler, loop, model/tool executors, session registry — around a JSX root. `/react` defaults `compiler: reactCompiler()`.
- Impl: `packages/app/src/react.ts:40`; base `packages/app/src/create-app.ts:81`; options `packages/app/src/harness.ts:336-893`.
- Tests: `app/src/__tests__/app-harness.spec.tsx`, `app-lifecycle-hooks.spec.tsx`.
- **SHIPPED** (but see 0.3).

```tsx
import { createApp } from "@agentick/app/react";
import { System } from "@agentick/compiler-react";
import { openai } from "@agentick/model-openai";

const app = await createApp(<System>You are helpful.</System>, { model: openai("gpt-4o-mini") });
```

### A2. `app.send(string | SendInput)` — one-shot ephemeral send

- Runs one execution in a throwaway session and returns `SendResult` directly.
- Impl: `packages/app/src/harness.ts:2481` (delegates to `runOnce`, `:1981`).
- Tests: only `app-lifecycle-hooks.spec.tsx:71`, which asserts a hook fired, **not** the response. _Verified_ (`hello.tsx`): system prompt + user message reach the model; response returned.
- **SHIPPED**, caveats: stateless between calls; failures resolve rather than throw (B1).

```tsx
const { response } = await app.send("Hi");
```

### A3. Provider adapters

- `openai(model?, opts?)` `packages/model-openai/src/openai-adapter.ts:276` (default `gpt-4o-mini`, env `OPENAI_API_KEY`); `anthropic(model?, opts?)` `packages/model-anthropic/src/anthropic-adapter.ts:258` (env `ANTHROPIC_API_KEY`); `google(model)` + `google.images` / `google.embeddings` `packages/model-google/src/index.ts:29`; `aisdk(model)` `packages/model-ai-sdk/src/index.ts:14`.
- Tests: `model-anthropic/src/__tests__/conformance.spec.ts`, `cache-declaration.spec.ts`, etc.; equivalents in each provider package.
- **SHIPPED.**

```ts
import { anthropic } from "@agentick/model-anthropic";
const app = await createApp(<Agent />, { model: anthropic("claude-sonnet-5") });
```

### A4. Sessions — `app.createSession()` → `session.send()` → `handle.result`

- Persistent conversation; same `sessionId` twice = open-or-rehydrate.
- Impl: `app/src/harness.ts:1971`; `packages/session/src/harness.ts:1513`; types `packages/spec/src/protocol/session-harness.ts:284` (SendInput), `:536` (SendResult), `:611` (SessionExecutionHandle), `:977` (SessionHarnessProtocol).
- Tests: `session/src/__tests__/streaming-handle.spec.tsx`, `app/src/__tests__/app-harness.spec.tsx`.
- **SHIPPED.**

```ts
const session = await app.createSession({ sessionId: "chat-1" });
const handle = await session.send({ messages: [{ role: "user", content: "Hi" }] });
const { response, usage, stopReason, ticks } = await handle.result;
```

### A5. Streaming — `handle.events()` / `readable()` / `pipeTo()`

- Async iterable of `StreamEvent` (kebab-case: `execution-start`, `tick-start`, `message-start`, `content-delta {delta}`, `content`, `tool-call`, `tool-dispatch-start`, `tick-end`, `execution-end`, `result`, …).
- Types: `packages/spec/src/data/streaming.ts:107-200`, union at `:585`.
- Tests: `session/src/__tests__/streaming-handle.spec.tsx:102,176`, `execution-handle-streaming.spec.ts`. _Verified_ (`stream.tsx`): full sequence observed; iterating doesn't consume `.result`.
- **SHIPPED.**

```ts
for await (const e of handle.events()) {
  if (e.type === "content-delta") process.stdout.write(e.delta);
}
```

### A6. `run()` — one execution, auto-teardown

- Impl: `packages/app/src/run.ts:88`; React variant `react.ts:58`.
- Tests: `app/src/__tests__/run.spec.tsx` (8 tests: `.result`, `.events()`, teardown, history seeding).
- **SHIPPED**; README streaming example broken (B3).

```tsx
import { run } from "@agentick/app/react";
const result = await run(<Agent />, { model, messages: [{ role: "user", content: "hi" }] }).result;
for await (const e of run(<Agent />, { model, messages }).events()) console.log(e.type);
```

### A7. `generate()` — one model call, no tree/loop

- Impl: `packages/model/src/generate.ts:113`. Tests: `model/src/__tests__/generate.spec.ts`. _Verified_ (`gen.ts`).
- **SHIPPED**; no string content (B11).

```ts
import { generate } from "@agentick/model";
const r = await generate({
  model,
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
});
```

### A8. Structured output — `send({ output: schema })` → `result.data`

- `SendInput.output` (Standard Schema; zod works). Tests: `session/src/__tests__/structured-send.spec.ts`, `structured-output.spec.ts`. _Verified_ (`features.tsx`): `data: {"answer":42}`.
- **SHIPPED.** Per session README:186, native `responseFormat` is dropped by Anthropic + ai-sdk adapters; the terminal-tool strategy covers it.

```ts
const h = await session.send({ messages, output: z.object({ answer: z.number() }) });
const { data } = await h.result; // { answer: number } | undefined
```

### A9. Steering / `onBusy`

- A `send` during a running execution joins it (returns the in-flight handle); `onBusy: "queue"` waits for quiescence and runs fresh. Structured sends default to queue.
- Tests: `session/src/__tests__/extended-surface.spec.ts:681`; `structured-send.spec.ts:220,262`.
- **SHIPPED**; README gap: queued sends invisible to clients.

```ts
await session.send({ messages: [{ role: "user", content: "wait — dry run only" }] });
await session.send({ messages, onBusy: "queue" });
```

### A10. Abort / cancellation ladder

- `handle.abort()`, `session.abort(reason, { cascade })`, `app.abortExecutionTree`, `destroySession`, app-wide `signal`.
- Tests: `app/src/__tests__/cascading-abort.spec.tsx`, `app-signal.spec.tsx`, `destroy-session.spec.tsx`. _Verified_ (`late.tsx`): `stopReason: "aborted"`.
- **SHIPPED.**

```ts
const h = await session.send({ messages });
await h.abort("user cancelled");
```

### A11. Model swap — `session.model.setModel(adapter)` / `setTarget` / `.use` / `.guard`

- Impl: `packages/session/src/model-facade.ts:216`. Tests: `app/src/__tests__/set-model.spec.tsx` (6).
- **SHIPPED.** Caveats: throws `ModelExecutorBuilderMissingError` on a BYO-`modelExecutor` app; per-send override takes `modelExecutor`+`target`, not an adapter (B9).

```ts
await session.model.setModel(openai("gpt-4o"));
```

### A12. Per-tick model — `useModelRegistration` / `<model-declaration>`

- `compiler-react/src/index.ts:88`. Tests: `session/src/__tests__/model-bridge.spec.tsx`.
- **PARTIAL.** Takes a spec-typed registration. **`<Model model={adapter}>` does not exist** but is referenced in 5+ READMEs (B6).

### A13. Interceptors — `hooks` / `guards` / `app.use` / `app.guard` / `app.hook` / `app.hooks.X` / `app.guards.X` / `app.fx.use`

- Typed `onBefore<Verb>`/`onAfter<Verb>`/`on<Verb>` hooks derived from the command registry; guards return `{kind:"veto"|"replace"|"defer"}` or void; `use` is pure-async middleware with explicit `ctx` (`ctx.op` PascalCase: `SessionSend`, `LoopTick`, `ModelGenerateStream`, `ToolDispatch`, `ToolConfirm`, …).
- Impl: `packages/runtime/src/substrate/base-harness.ts:692` (use), `:809` (fx), `:889` (guard), `:925` (guards), `:1027` (hook), `:1052` (hooks); app options `app/src/harness.ts:840` (hooks), `:857` (guards).
- Tests: `app/src/__tests__/hooks-cascade.spec.tsx` (9), `declarative-hooks-conformance.spec.tsx`, `runtime/src/__tests__/guard-bag.type.spec.ts`. _Verified_ (`features.tsx`, `late.tsx`): hooks, guards, middleware fire; **late registrations reach already-created sessions**.
- **SHIPPED** at app scope; session scope PARTIAL (B4).

```ts
const app = await createApp(<Agent />, {
  model,
  hooks: { onAfterToolDispatch: (r) => redact(r) },
  guards: { toolDispatch: (i) => (i.name === "rm" ? { kind: "veto", reason: "no" } : undefined) },
});
app.use(async (input, next, ctx) => { console.log(ctx.op); return next(input); });
```

### A14. Session-scoped hooks — `createSession({ hooks })`

- Augmentation `app/src/harness.ts:201`. Tests: `hooks-cascade.spec.tsx:107,300` (composes app-outer; list form).
- **SHIPPED** for `hooks`; no `guards` field on createSession.

### A15. `tool:confirm` — the approval step as a command (blueprint 114, commit `888892d2e`)

- `exposure:"internal"` command nested under dispatch; `onToolConfirm` / `onBeforeToolConfirm` / `onAfterToolConfirm` / `guards.toolConfirm`. `ask` projected from `requiresConfirmation`, else `destructiveHint`/`readOnlyHint`. Replaced the deleted `confirmationPolicy` option.
- Impl: `packages/tool-executor/src/harness.ts:286-294`, body `:742`.
- Tests: `tool-executor/src/__tests__/confirm.spec.ts` (10), `app/src/__tests__/confirmation-grant-policy.spec.tsx` ("always allow" as an application pattern).
- **SHIPPED.** Commit notes interceptor ctx lacks `elicit`/`decisions` facets (runtime gap).

```ts
const granted = new Set<string>();
await createApp(<Agent />, { model, hooks: {
  onBeforeToolConfirm: (i) => (granted.has(i.declaration.name) ? { ...i, ask: false } : i),
}});
```

_(Shape derived from the documented `ToolConfirmInput`; not executed by me — grant-policy spec is the verified reference.)_

### A16. Delegation — `ctx.delegation.spawn` / `.fork`, `createApp({ agents })` (commits `95b7fb542`, `55cc7c43f`, `db029c01c`)

- Every app session's tool ctx carries `delegation`; named roots via `agents`; child inherits parent metadata (principal bag). Bundled model-facing `spawn`/`fork` tools are opt-in via `tools: delegationTools, toolHandlers: delegationHandlers`.
- Impl: `packages/session/src/tools/delegation/delegation.ts:93`; wiring `app/src/harness.ts:3010-3018`; tools `spawn.tool.ts`, `fork.tool.ts`.
- Tests: `app/src/__tests__/delegation.spec.tsx` (4). _Verified_ (`deleg.tsx`) runtime + tsc from a custom `createTool` handler.
- **SHIPPED.** `ctx.delegation` typed optional though always wired.

```tsx
import { System, createTool } from "@agentick/compiler-react";
const research = createTool({
  name: "research",
  description: "Research in a sub-agent",
  inputSchema: z.object({ topic: z.string() }),
  handler: async ({ topic }, { ctx }) => {
    const worker = await ctx.delegation!.spawn({ task: `Research ${topic}`, agent: "researcher" });
    return [{ type: "text", text: (await worker.result).response }];
  },
});
const app = await createApp(
  <>
    <System>Lead.</System>
    <research.Tool />
  </>,
  {
    model,
    agents: { researcher: <Researcher /> },
  },
);
```

### A17. Branching — `fork()` / `reply(entryId)` / `spawn({ agent, branch })` / `branch()` / `relation()`

- Impl: `packages/session/src/harness.ts:2384` (spawn), `:2592` (fork), `:2600` (reply), `:2615` (branch). `relation` re-exported from `@agentick/session`.
- Tests: `session/src/__tests__/branching.spec.ts` (15), `app/src/__tests__/fork.spec.tsx`, `branch-resolution.spec.tsx`. _Verified_ (`features.tsx`) fork.
- **SHIPPED.** Gap (app README): forking needs a live source.

```ts
const alt = await session.fork(); // new direction from the tip
const thread = await session.reply(entryId); // anchored side-thread
```

### A18. Durability / resume — `sessions.store`, `timeline.store`, `CheckpointCapable`

- `sessions` option `app/src/harness.ts:571`; `CheckpointCapable` `spec/src/protocol/hook-bridges.ts:145`; `session.snapshot()` / `restore()`.
- Tests: `session/src/testing/kill-resume-acceptance.ts:326-433`, `app/src/__tests__/session-residency.spec.tsx` (15), `session-eviction.spec.tsx`, `session-record-resume.spec.tsx`. _Verified_ (`resume.tsx`): a second app over shared stores sees the first app's turn.
- **SHIPPED.** Adapters present: `timeline-fs`, `timeline-postgres`, `tasks-store-postgres`. No Postgres **SessionStore** found (README: "later").

```tsx
import { InMemorySessionStore } from "@agentick/session";
import { MemoryTimelineStore } from "@agentick/timeline";
const stores = {
  sessions: { store: new InMemorySessionStore() },
  timeline: { store: new MemoryTimelineStore() },
};
const a1 = await createApp(<Agent />, { model, ...stores });
await (
  await (await a1.createSession({ sessionId: "c1" })).send({ messages })
).result;
await a1.close();
const a2 = await createApp(<Agent />, { model, ...stores });
const resumed = await a2.createSession({ sessionId: "c1" }); // history hydrated
```

### A19. Session registry verbs

- `getSession`, `listSessions`, `pageSessions`, `getSessionRecord`, `resumeSession`, `evictSession`, `closeSession`, `destroySession`, `setSessionMeta`, `abortExecutionTree`, `executionTreeContains`, `sessionTree`; eviction via `sessions.maxActive` / `idleTimeout`.
- Impl: `app/src/harness.ts:2057-2416`, `:3782-3878`. Tests: `session-residency`, `session-eviction`, `destroy-session`, `cascading-abort` specs.
- **SHIPPED.** Note `SessionRecord` id field is `id` (not `sessionId`).

### A20. Crash recovery — `onInterruptedExecution`, `resumeExecution`

- `app/src/harness.ts:595`. Tests: `interrupted-callback.spec.tsx`, `execution-resume.spec.tsx`, `reconcile-interrupted.spec.ts`.
- **SHIPPED** at app level; `session.resumeExecution` not on the typed session (B4).

### A21. `session.reflect()`

- One extra model turn with an appended instruction; cache prefix preserved; `output` supported. Impl `session/src/harness.ts:1712`. Tests: `session/src/__tests__/reflect.spec.tsx` (16).
- **PARTIAL:** works at runtime; `session.reflect` is **TS2339** on sessions from `app.createSession()` (_verified_, `reflect.tsx`).

### A22. Gates — `gate()`, `useGate`, `stopOnTools`

- `packages/gates/src/descriptor.ts:163` (stopOnTools); `gates/src/react/index.ts`. Tests: `gates/src/__tests__/gate.spec.tsx` (19), `session/src/__tests__/stop-on-tools.spec.tsx` (4).
- **SHIPPED.** Example from README, exports verified, not executed by me.

```tsx
import { useGate, stopOnTools } from "@agentick/gates/react";
function Agent() {
  const { element } = useGate("done", stopOnTools("submit_answer"));
  return (
    <>
      <System>…</System>
      {element}
    </>
  );
}
```

### A23. Loop bounds / failure policy / custom loop

- `defaultMaxTicks` (default **8**, `app/src/harness.ts:3128`; `session/src/harness.ts:1223`), per-send `maxTicks`, `timeoutMs`, `toolConcurrency`, `tickFailurePolicy`, `maxConsecutiveFailedTicks`, `defineLoop` (`loop-executor/src/define-loop.ts`). Stop reasons: provider reasons + `max_ticks | aborted | vetoed | executor_failed | halted | timeout | output_delivered` (`spec/src/data/execution-result.ts:213`).
- Tests: `app/src/__tests__/tick-failure-policy.spec.tsx`, `session/src/__tests__/tick-failure-recovery.spec.tsx`, loop-executor suite.
- **SHIPPED.**

### A24. Identity — `app.as(identity)`, `createSession({ principal, metadata })`

- `app/src/harness.ts:1985`. Tests: `session-principal-lifecycle.spec.tsx`, `session/src/__tests__/send-identity.spec.ts`.
- **SHIPPED.** (`as()` does not authenticate — trust contract documented in `base-harness.ts`.)

### A25. Modality / decision slots — `createApp({ images, embeddings, decisions })` → `ctx.images|embeddings|decisions`

- `app/src/harness.ts:399-403`, ctx wiring `:3006-3009`. Tests: `app/src/__tests__/decisions-slot.spec.ts`.
- **SHIPPED**; `@agentick/model-typesafe` (`typesafe.decisions`) not in versioning groups (0.5).

### A26. Namespace slots & HookBridges augmentation (ADR 27/93)

- `createApp({ timeline | knobs | state | code | … })` exists only because the owning package augments the empty `NamespaceSlots` seed (`spec/src/protocol/namespace-slots.ts:42`; e.g. `knobs/src/augment.ts:39`).
- Tests: `app/src/__tests__/namespace-slot-install.spec.tsx`, `genesis-lifecycle.spec.tsx`.
- **SHIPPED.** Doc mismatch: CLAUDE.md says `HookBridges` is an **empty** seed; it hardcodes `data`, `loop`, `session`, `tools?`, `models?` (`spec/src/protocol/hook-bridges.ts:61-66`). Harness slots (timeline, knobs, …) are augmented.

### A27. Observability — `telemetry`, `ctx.log` / `ctx.trace` / `ctx.metrics` / `ctx.run`, `app.events()`, `roundTripRecorder`

- `app/src/telemetry-wiring.ts`, `app/src/harness.ts:2416`; `session/src/round-trip-recorder.ts`. Tests: `telemetry-e2e.spec.tsx`, `telemetry-spine-e2e.spec.tsx`, `app/src/__tests__/round-trip-recorder.spec.tsx`.
- **SHIPPED.**

### A28. Cluster — `createApp({ cluster })`

- `create-app.ts:88-150`. Tests: `create-app-cluster.spec.tsx`. **SHIPPED**; not onboarding material.

### A29. Test doubles

- `scriptedAdapter(text | steps, opts?)` from `@agentick/model/testing` (`model/src/testing/scripted-adapter.ts`) — one-liner; steps script text, chunks and tool calls; `.requests()`, `.calls()`. `FakeLanguageModelExecutor` from `@agentick/model-executor` — needs journal + bus + inbox (substrate leak). Both used across app tests.
- **SHIPPED.**

### A30. `openSession`

- **ASPIRATIONAL as an in-process app API.** Exists only on the wire/client side: `gateway/src/wire/session-extension.ts`, `client-core/src/handles.ts`, `spec/src/wire/find-session.ts`. In-process equivalents: `createSession({ sessionId })` / `resumeSession(id)`.

### A31. The metapackage (`agentick`)

- **ASPIRATIONAL / PLANNED.** See §0.1–0.2 and §C.

---

## B) DX LEDGER

### High

**B0. Per-package import tax — no metapackage.**

- Where: every adopter entry point; canonical example `example/v2-real/package.json` declares **7 `@agentick/*` deps** (app, compiler-react, knobs, model-ai-sdk, spec, state, timeline) + react + zod.
- Measured tax for today's minimal agent: **4 installs** (`@agentick/app`, `@agentick/compiler-react`, `@agentick/model-openai`, `react`) + 3 dev deps, **3 import lines from 3 packages**. A realistic agent (tool + knob + timeline + gate) is **6–7 import lines from 6 packages** (`app/react`, `compiler-react`, `model-openai`, `knobs/react`, `timeline/react`, `gates/react`, `zod`). Worse: `@agentick/app` lists `@agentick/compiler-react` as an **optional peer**, so importing `@agentick/app/react` without separately installing compiler-react fails at resolution.
- A React dev predicts one package (`next`, `react-router`, `ai`). Subpath-per-harness `/react` imports read as internal architecture.
- Fix: ship the `agentick` metapackage in §C: `import { createApp, System, createTool, useKnob } from "agentick"`.

**B1. A failed model call resolves silently.**

- _Verified_ (`real2.tsx`): no `OPENAI_API_KEY` → `app.send("Hi")` resolves `response: ""`, `stopReason: "executor_failed"`, exit 0, nothing printed. The real error is buried at `result.stopCause.error.message` ("Missing credentials…").
- The very first thing a newcomer runs fails invisibly.
- Fix: `handle.result` / `app.send` reject with a typed `ExecutionFailedError` (carrying `stopCause`) when `stopReason === "executor_failed"`; opt out via `send(input, { settle: true })`. Minimum: one console warning when no subscriber observed the failure.

**B2. README app-level tools pattern is broken.**

- `packages/app/README.md:742`: `createApp({ tools: [calculator] })` with `createTool` from `@agentick/tool`. _Verified_: `TS2739 CreatedTool is missing … id, name, description, inputSchema, exposure`, runtime `ToolNotFoundError … registered: [undefined]`.
- `tools` takes `ToolDeclaration[]`; handlers must go in a parallel `toolHandlers: Map<handlerRef, handler>` (as `hooks-cascade.spec.tsx` does).
- Fix: `tools` accepts `CreatedTool | ToolDeclaration` and registers the handler: `createApp(<Agent/>, { model, tools: [calculator] })`.

**B3. README `run()` streaming example throws.**

- `packages/app/README.md:59` `for await (const event of run(<Agent/>, …))` → _verified_ `TypeError: … not async iterable`.
- Fix: `RunHandle` implements `[Symbol.asyncIterator]` delegating to `.events()`, or correct the README.

**B4. Session-level interceptors and verbs are documented but untyped.**

- session README lines 237, 437, 464, 533, 555, 666-710 use `session.hook`, `session.hooks.X`, `session.use`, `session.reflect`. `app.createSession()` returns `SessionHarnessProtocol`, which lacks `use`, `fx`, `guard`, `hook`, `hooks`, `reflect`, `resumeExecution`, `persist` → _verified_ TS2339 for each (`surfaces.tsx`). They exist at runtime on `SessionHarness`.
- Fix: add them to the protocol (they're universal `BaseHarness` surfaces), or type `createSession` as returning the concrete session.

**B5. The canonical example teaches a falsehood.**

- `example/v2-real/src/agent.tsx:71`: "Nothing injects history automatically" — false since ADR 63 (default timeline surfacing; `compiler-react/src/__tests__/surfacing.spec.tsx:90`, `boundary-diagnostics.spec.tsx:161`). _Verified_ (`hello.tsx`): user message reaches the model with no `<Timeline/>`.
- Fix: delete the comment; drop the needless `<Timeline />` from the minimal example.

**B6. `<Model>` referenced everywhere, doesn't exist.**

- `app/src/harness.ts:~375` JSDoc, `app/README.md:78,687`, `session/README.md:186,246,263,585`, model-anthropic/-google/-ai-sdk/client READMEs describe a "per-tick `<Model>`" cascade. No export; compiler-react README lists it as deferred.
- Fix: ship `<Model model={adapter} />` over `useModelRegistration`, or rewrite the references.

**B7. App README contradicts the code on the interceptor cascade.**

- `app/README.md:595` and `base-harness.ts:984` say interceptors registered after a session exists don't reach it. _Verified_ (`late.tsx`): late `app.use`/`app.hook`/`app.guard` **do** reach an existing session. `runtime/README.md:461` ("Tier 3 — live") is correct. Also stale: `base-harness.ts:690` says `SessionHarness.send`/`AppHarness.createSession` "aren't wrapped" — both appear as ops (`SessionSend`, `AppCreateSession`).
- Fix: delete the wrong claims.

**B8. No public install story.**

- 0.3 (not on npm) + B0 (no metapackage) + optional-peer trap.
- Fix: publish; metapackage.

### Medium

**B9. Five ways to execute, stateful/stateless split across the same verb.**

- `app.send`, `app.runOnce`, `run()`, `session.send`, `generate`. `app.send` is **stateless** (fresh ephemeral session per call) while `session.send` is stateful — a React dev will expect `app.send` to remember. `session.send` takes no string (`app.send` does) and needs a double await: `(await (await session.send(x)).result)`. Per-send model override requires `modelExecutor`+`target`, not an adapter.
- Fix: `session.send("hi")` accepts a string and returns a thenable handle (the trick `run()` already uses): `const { response } = await chat.send("hi"); for await (const e of chat.send("hi")) …`. Rename `app.send` → `app.once` (or drop it for `run`). Accept `send({ model: adapter })`.

**B10. Four streaming switches, three names.**

- Adapter `openai(m, { stream })` (default false; affects only `execute()`), app `streaming`, session `streaming`, send `stream` (`spec/src/protocol/session-harness.ts:352-364`).
- Fix: one name (`stream`) at app/session/send; make the adapter flag internal.

**B11. Inconsistent message content shapes.**

- `send` accepts `content: string`; `generate` requires parts — _verified_ TS2322.
- Fix: accept `string` everywhere.

**B12. Near-duplicate names.**

- `close()` ≡ `closeApp()` (`harness.ts:2423,2459`; README and examples mix both). `defaultMaxTicks` (app) vs `maxTicks` (createSession/send) vs `session: { defaultMaxTicks }`. `initialProps` (app/session) vs `props` (send). Root element is positional in `createApp`, `rootElement` in `createSession`, `agent` in `spawn`.
- Fix: keep `close`, `maxTicks`, `props`, `agent`.

**B13. JSX-declared tools don't exist until the first send; default exposure blocks host dispatch.**

- _Verified_: `session.tools.dispatch("add")` right after `createSession()` → `ToolNotFoundError` (tree mounts lazily on first send). Then, without `exposure: ["model","dispatch"]` → `ToolPermissionError: not exposed via "dispatch"`.
- Fix: mount at `createSession` (or document loudly); make the error message name the fix.

**B14. Two `createTool`s.**

- `@agentick/tool` (registration bundle) vs `@agentick/compiler-react` (adds `.Tool` + `use()`). READMEs mix them (app README uses `@agentick/tool`, the example uses compiler-react).
- Fix: one export in the metapackage (the React one, which is a superset).

**B15. Internal plumbing on the public session type.**

- `SessionHarnessProtocol` (`spec/src/protocol/session-harness.ts:977`) exposes `applyExecutorResult`, `applyToolResults`, `appendEntry`, `notifyLifecycle`, `prepareRequest`, `project`, `compile`.
- Fix: split public `Session` from internal `SessionPort`.

**B16. Delegation opt-in is two parallel options; ctx slot typed optional.**

- `tools: delegationTools, toolHandlers: delegationHandlers`; `ctx.delegation?` though always wired.
- Fix: `tools: [delegation]` (B2 fix enables it); non-optional ctx slot.

**B17. `createApp` requires top-level await → ESM + ES2022.**

- Acceptable, but docs must state `"type": "module"`; or make `createApp` sync with lazy readiness.

**B18. Two test doubles, one leaks substrate.**

- `scriptedAdapter("text")` vs `new FakeLanguageModelExecutor(id, new MemoryJournal(), new LocalEventBus(), new LocalInbox(), {...})` — the app/session tests overwhelmingly use the verbose one, so copy-paste from tests teaches substrate.
- Fix: docs + tests standardize on `scriptedAdapter`; re-export as `agentick/testing`.

### Low

**B19. CLAUDE.md is wrong in five places the site might copy.** (1) `createTool({ input: schema })` (`CLAUDE.md:256`) — field is `inputSchema` (`tool/src/create-tool.ts:71`). (2) `ctx.setState` (`CLAUDE.md:249,259`) — does not exist on the tool ctx. (3) Metapackage described as existing. (4) `knob()` / `isKnob()` primitives listed — no such export anywhere in `packages/` (rg for `export (function|const) (knob|isKnob)` is empty). (5) Semantic `<List>`, `<ListItem>`, `<Table>`, `<Row>`, `<Column>` listed — not exported from `@agentick/compiler-react` (index exports `System…Paragraph, H1–H3` only, `compiler-react/src/index.ts:131-141`).

**B20. compiler-react README gap is stale.** It says `<Text>`, `<Code>`, `<Image>`, `<Audio>`, `<Video>` are "not exported"; they are (`compiler-react/src/index.ts:144`, plus `ToolResult`).

**B21. Leaked internal vocabulary.** "harness", "substrate", "inbox", "journal", "bus", "HookBridges", "namespace slots", "genesis", "hibernated", ADR numbers in public JSDoc (`ctx.delegation (ADR 66)`), kebab-case event names beside snake_case stop reasons (`executor_failed`, `max_ticks`, `output_delivered`). Fix: keep out of user docs; normalize casing.

**B22. No `guards` on `createSession`** (only `hooks`, `app/src/harness.ts:201`). Add for symmetry.

---

## Hello world today (verified)

`hello.tsx` executed with `scriptedAdapter` → printed the response; the model received `[system "You are a helpful assistant.", user "Hi"]`. The OpenAI version below passes `tsc --noEmit` (strict) and exits cleanly with no `app.close()` (`noclose.tsx`).

```tsx
// npm i @agentick/app @agentick/compiler-react @agentick/model-openai react
// npm i -D typescript tsx @types/react
// (not installable from public npm today; React 19; "type": "module"; tsconfig "jsx": "react-jsx")
import { createApp } from "@agentick/app/react";
import { System } from "@agentick/compiler-react";
import { openai } from "@agentick/model-openai";

const app = await createApp(<System>You are a helpful assistant.</System>, {
  model: openai("gpt-4o-mini"),
});
console.log((await app.send("Hi")).response);
```

**Count:** 4 runtime installs + 3 dev installs; **3 import lines from 3 packages**; 2 statements. It is stateless (each `app.send` a fresh session). The stateful version adds 2 statements and the double await:

```tsx
const chat = await app.createSession();
console.log(
  (await (await chat.send({ messages: [{ role: "user", content: "Hi" }] })).result).response,
);
```

---

## C) Proposed metapackage surface (`agentick`)

**Goal:** one install, one import for the agent; the provider is the only second import. Principle (ADR 27 intact): the metapackage is **pure re-exports + dependency pinning** — no code, no privileged wiring. Built-ins are what `createApp` already constructs (they're dependencies of `@agentick/session`); the metapackage just makes their authoring surfaces reachable from one specifier. The barrel rule (memory: _barrels are single-environment_) forces the server/client split into separate subpaths.

### Target hello world (1 install, 2 imports)

```tsx
// npm i agentick @agentick/model-openai        (react as peer)
import { createApp, System } from "agentick";
import { openai } from "@agentick/model-openai";

const app = await createApp(<System>You are helpful.</System>, { model: openai("gpt-4o-mini") });
const chat = await app.createSession();
console.log((await chat.send("Hi")).response); // needs B9's string + thenable send
```

Without B9, it's the same with `app.send("Hi")` (stateless) — works on today's code once the re-exports exist.

Optional stretch to **one import**: `agentick/openai`, `agentick/anthropic`, `agentick/google` thin re-export subpaths with the provider SDK as an **optional peer dependency** (so installing `agentick` does not pull `openai` + `@anthropic-ai/sdk` + `@google/genai`). Recommendation: keep providers as separate installs (`@agentick/model-openai`), because an optional peer that errors on import is a worse first-run than a second `npm i`. The Vercel `ai` package took the same route (`@ai-sdk/openai` separate).

### Subpaths

| Subpath                 | Environment                    | Re-exports (all names verified to exist today)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentick`              | Node (server), React authoring | **App:** `createApp`, `run` (from `@agentick/app/react`), types `CreateAppOptions`, `RunOptions`, `RunHandle`, `AppHarness`. **Authoring (from `@agentick/compiler-react`):** `System`, `User`, `Assistant`, `Message`, `Section`, `Grounding`, `Event`, `Paragraph`, `H1`–`H3`, `Text`, `Code`, `Image`, `Audio`, `Video`, `ToolResult`, `Output`, `ProviderTool`, `ToolGate`, `Project`, `createTool`, `useData`, `useSession`, `useLoopControl`, `useContextInfo`, `useActiveModel`, `useModelRegistration`, the `useOn*` observers, `useGuardToolDispatch`, `useTransformToolDispatch`, `useTransformModelInput`. **Built-in React surfaces:** `Timeline`, `useTimeline`, `Transcript`, `Compaction` (`@agentick/timeline/react`); `Knobs`, `useKnob` (`@agentick/knobs/react`); `useSessionState` (`@agentick/state/react`); `useGate`, `gate`, `stopOnTools` (`@agentick/gates/react`). **Tools:** `createToolGroup` (`@agentick/tool`), `delegationTools` (`@agentick/session`). **Model utilities:** `generate`, `generateObject`, `withRetry`, `withFallback` (`@agentick/model`). **Common types** from `@agentick/spec`: `SendInput`, `SendResult`, `StreamEvent`, `ContentBlock`, `ToolDeclaration`. |
| `agentick/jsx-runtime`  | —                              | **Not needed** today: the React compiler uses React's own `react/jsx-runtime` (`jsxImportSource: "react"`). Omit; v1 had one, v2 doesn't need it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `agentick/server`       | Node                           | `createGateway` (`@agentick/gateway`) + the HTTP/WebSocket transports — serving apps over the wire. Kept out of the root because it drags transport deps a pure in-process agent doesn't need.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `agentick/client`       | Browser                        | `createClient` (`@agentick/client`, which re-exports `@agentick/client-core`). Browser-safe only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `agentick/client/react` | Browser + React                | `useHandle`, `useView` (`@agentick/client-react`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `agentick/stores`       | Node                           | `InMemorySessionStore` (`@agentick/session`), `MemoryTimelineStore` (`@agentick/timeline`), `defineTimeline`, `hydrateTail`. Postgres/fs stores stay separate installs (`@agentick/timeline-postgres`, `@agentick/timeline-fs`) — they carry driver deps.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `agentick/testing`      | Node (test)                    | `scriptedAdapter` (`@agentick/model/testing`), `flush`, `waitFor` (`@agentick/compiler-react/testing`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### Bundled vs. installed separately

| Bundled (dependencies of `agentick`)                                                                                    | Separate install                                                                                                                                                                                                                                                           | Why                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| app, session, compiler, compiler-react, runtime, spec, utils, pubsub, store                                             | —                                                                                                                                                                                                                                                                          | the spine; `createApp` can't run without them                                               |
| timeline, knobs, state, gates, tasks, elicitation, resources, tool, tool-executor, loop-executor, model, model-executor | —                                                                                                                                                                                                                                                                          | already transitive deps of `@agentick/session`; bundling only adds reachability             |
| gateway + transports, client, client-core, client-react                                                                 | —                                                                                                                                                                                                                                                                          | small, workspace-internal; exposed via subpaths so the root barrel stays single-environment |
| —                                                                                                                       | `@agentick/model-openai`, `-anthropic`, `-google`, `-ai-sdk`, `-typesafe`                                                                                                                                                                                                  | each pulls a heavy provider SDK                                                             |
| —                                                                                                                       | `@agentick/mcp`, `@agentick/sandbox*`, `@agentick/code*`, `@agentick/skills`, `@agentick/prompts(-react)`, `@agentick/live`, `@agentick/subscriptions`, `@agentick/connector`, `@agentick/eval`, `@agentick/credentials`, `@agentick/telemetry-otlp`, `@agentick/devtools` | optional extensions (ADR 27 — same pattern, packaging difference only)                      |
| —                                                                                                                       | `@agentick/timeline-postgres`, `timeline-fs`, `tasks-store-postgres`, `cluster-*`                                                                                                                                                                                          | infrastructure adapters with driver deps                                                    |
| peer: `react@^19`                                                                                                       |                                                                                                                                                                                                                                                                            | the adopter owns their React version (compiler-react already peers on it)                   |

### Obligations the metapackage creates

1. **Reverse the optional-peer trap.** `agentick` must depend on `@agentick/compiler-react` directly; `@agentick/app`'s optional peer then stops being an adopter-facing concern.
2. **Augmentations must load.** `NamespaceSlots` / `ToolHandlerCtxExtensions` augmentations (`createApp({ timeline })`, `ctx.delegation`, `session.knobs`) only type-check if the augmenting module is in the compilation. Re-exporting from each package's index (which imports its `augment.ts`) satisfies this. Add a type test in the metapackage asserting `createApp({ timeline: {…}, knobs: {…}, state: {…} })` compiles and `ctx.delegation` is visible, so a future tree-shaken re-export can't silently drop an augmentation.
3. **New Package Checklist** (CLAUDE.md): both entries in `pnpm-workspace.yaml` (fixed group + release lane), typedoc entry, website `PACKAGE_GROUPS`, README.
4. **Fix the versioning holes first** (0.5): `@agentick/completions` must be in the fixed group before `agentick` depends transitively on it.
5. **Name collision:** public npm `agentick@0.15.4` is v1. Publishing v2 as `agentick@1.0.0-next.x` on a `next` dist-tag avoids clobbering `latest` until the v2.0 cut.

### What stays per-package even with the metapackage

Anything with a heavy or environment-specific dependency (provider SDKs, DB drivers, docker/lambda sandboxes), and every optional extension. That keeps the "built-ins are bundled, not privileged" line exact: the metapackage decides **what's reachable from one specifier**, never what's special in code.
