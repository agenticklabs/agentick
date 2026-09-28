# Inventory — models, provider adapters, model selection, caching, context size, eval

Read-only research on `feat/v2` @ `db029c01c`. Paths relative to `/Users/ryan/Documents/agentick/packages/` unless absolute.

**Global caveat:** no test in the repo calls a real provider API. Anthropic/OpenAI/Google are tested against hand-stubbed SDK clients; AI SDK against `MockLanguageModelV2`. Every "tested" below means tested against a stub. Where the code sends something I believe the live API rejects, confidence is stated.

---

# A) INVENTORY

## A1. Model selection

### 1. `createApp(<Agent/>, { model: adapter })` — app default model — **SHIPPED**

- What: the app wraps the adapter in the one `LanguageModelExecutor` on its substrate, app interceptors wired.
- Impl: `app/src/harness.ts:379` (option), `:1377-1391` (wrap); both `model`+`modelExecutor` throws (`:1366`); bare adapter on `modelExecutor` throws (`:1372`).
- Test: `app/src/__tests__/set-model.spec.tsx:55`; model-less app legal `:110`, `:117`.

```tsx
import { createApp } from "@agentick/app/react";
import { System } from "@agentick/compiler-react";
import { Timeline } from "@agentick/timeline/react";
import { anthropic } from "@agentick/model-anthropic";

function Agent() {
  return (
    <>
      <System>Be terse.</System>
      <Timeline />
    </>
  );
}
const app = await createApp(<Agent />, { model: anthropic("claude-sonnet-4-5") });
```

### 2. `createApp({ modelExecutor, target })` — BYO engine — **SHIPPED**

- Pre-built executor or `ExecutorFactory` (factory form marked legacy, `TODO(#151)`, `app/src/harness.ts:381-393`). Test-grade; not a user-facing path.

### 3. `session.model.setModel(adapter | RegisteredModel)` / `setTarget` / `use` / `guard` — runtime swap — **SHIPPED**

- Impl: `session/src/model-facade.ts:87-150`; builder `app/src/harness.ts:1464`.
- Test: `app/src/__tests__/set-model.spec.tsx:55`, `:76` (BYO-executor app: `setModel(adapter)` throws), `:152` (works on model-less app).

```ts
const session = await app.createSession();
await session.model.setModel(openai("gpt-4o-mini"));
```

### 4. Per-send `session.send({ modelExecutor, target })` — **PARTIAL**

- Impl: `spec/src/protocol/session-harness.ts:341`, `:347`; consumed `session/src/harness.ts:3580-3581`.
- Test: `set-model.spec.tsx:134`.
- Caveat: takes an executor **instance**, not an adapter — no `send({ model: openai(...) })`. `target` alone can switch `modelId` on the three native adapters (`openai-adapter.ts:607`, `anthropic-adapter.ts:740`, `google-adapter.ts:938`: `target.modelId ?? defaultModel`), but NOT on `aisdk` (handle bound to one model, `ai-sdk-adapter.ts:228`).

### 5. Per-tick model: `useModelRegistration(ref, RegisteredModel)` + `<model-declaration>` (ADR 56) — **PARTIAL**

- Impl: `compiler-react/src/react/hooks/use-model-registration.ts:43`; contributor `compiler/src/collect/contributors/model-declaration.ts`; precedence tick-IR > send > session.
- Tests: `compiler-react/src/__tests__/model-registration.spec.tsx:43`; `session/src/__tests__/model-bridge.spec.tsx:113`; `loop-executor/src/__tests__/response-format-overlay.spec.ts:86`.
- Caveats: requires a hand-built `RegisteredModel { modelExecutor, target }` = constructing an executor from 4 substrate objects; the hook RETURNS an element the caller must render; the `<Model model={adapter}>` sugar is deferred and does not exist (B1). A privately constructed executor does NOT get the app's interceptors/telemetry (the app only wires them for executors it builds, `app/src/harness.ts:1379-1389`); whether its events reach `app.events()` / lifecycle hooks: **unknown**, no test found.

```tsx
import { useModelRegistration, System } from "@agentick/compiler-react";
import { LanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { openai } from "@agentick/model-openai";

const adapter = openai("gpt-4o-mini");
const cheap = {
  modelExecutor: new LanguageModelExecutor(
    "cheap",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    { adapter },
  ),
  target: adapter.target,
};
function Agent() {
  const decl = useModelRegistration("cheap", cheap);
  return (
    <>
      {decl}
      <System>Summarize.</System>
    </>
  );
}
```

### 6. `<model id="gpt-4o" | ref="…">` intrinsic — selection half — **ASPIRATIONAL (inert)**

- Contributor builds `config.model = { kind: "by-id" | "by-ref" }` (`compiler/src/collect/contributors/model.ts:55-60`). Workspace-wide grep for `config.model` / `config?.model` hits only two tests (`compiler/src/__tests__/contributors.spec.ts:121`, `compiler-react/src/__tests__/collect.spec.tsx:218`). No runtime consumer. `<model id="gpt-4o-mini" />` typechecks and silently does nothing.

### 7. `<model temperature maxOutputTokens topP frequencyPenalty presencePenalty stopSequences responseFormat toolChoice providerOptions>` — generation knobs — **SHIPPED**

- Impl: intrinsic typing `compiler-react/src/react/jsx-intrinsics.ts:~155`; contributor `compiler/src/collect/contributors/model.ts`; `buildParameters` `model/src/canonical-projection.ts:84-123`; each adapter translates, dropping unsupported.
- Tests: `model/src/__tests__/canonical-projection.spec.ts`; tree `providerOptions` beating factory bag tested per adapter (anthropic/openai/google/ai-sdk executor specs, e.g. `openai-executor.spec.ts:657`, `:668`; `google-executor.spec.ts:744`).

```tsx
<model
  temperature={0.2}
  maxOutputTokens={2048}
  providerOptions={{ openai: { reasoning_effort: "high" } }}
/>
```

### 8. `useActiveModel()` — provider/modelId/capabilities of the model about to be called this render — **SHIPPED**

- Impl: `compiler-react/src/react/hooks/use-active-model.ts:26`. Test: `compiler-react/src/__tests__/render-context.spec.tsx:91`, `:122`.

```tsx
import { useActiveModel } from "@agentick/compiler-react";
const model = useActiveModel();
const toolsOk = model?.capabilities?.supportsTools !== false;
```

## A2. Standalone calls

### 9. `generate` / `generateStream` — single model call, tools advertised not executed — **SHIPPED**

- Impl: `model/src/generate.ts:113`, `:147`. Tests: `model/src/__tests__/generate.spec.ts:19`, `:28`, `:43`, `:67`, `:85`.
- Caveat: executor `model:provider-request` hooks do not fire on this path (by design, `generate.ts` header).

```ts
import { generateStream } from "@agentick/model";
import { openai } from "@agentick/model-openai";

const h = generateStream({
  model: openai("gpt-4o"),
  messages: [{ role: "user", content: [{ type: "text", text: "Haiku on b-trees" }] }],
});
for await (const d of h.stream) if (d.type === "content-delta") process.stdout.write(d.delta);
const final = await h.result;
```

### 10. `generateObject({ model, schema, messages })` — Standard-Schema-validated object — **SHIPPED** (native constraint only on OpenAI/Google)

- Impl: `model/src/generate-object.ts:84`. Tests: `generate-object.spec.ts:35`, `:52`, `:62`, `:76`.
- Caveat: on Anthropic / ai-sdk / chatjimmy the `responseFormat` is dropped; validation only (B6).

```ts
import { generateObject } from "@agentick/model";
import { openai } from "@agentick/model-openai";
import { z } from "zod";

const { object } = await generateObject({
  model: openai("gpt-4o"),
  schema: z.object({ total: z.number(), currency: z.string() }),
  messages: [{ role: "user", content: [{ type: "text", text: "Parse: $42 USD" }] }],
});
```

### 11. In-app structured output: `send({ output: schema })` → `result.data`; `send({ responseFormat })`; `useResponseFormat()` — **SHIPPED** (owned by session inventory)

- Spec: `spec/src/protocol/session-harness.ts:472` (`responseFormat`), `:474-492` (`output`, terminal-tool strategy). Tests: `session/src/__tests__/structured-output.spec.ts`, `structured-send.spec.ts`; hook `compiler-react/src/react/hooks/use-response-format.ts`, test `render-context.spec.tsx:143`, `:170`.

## A3. Resilience & observability

### 12. `withRetry` / `withFallback` / `tapModel` — **SHIPPED**

- Impl: `model/src/combinators.ts:434` (withRetry, overloads also for image/embedding adapters `:429-433`), `:460` (withFallback), `:315` (tapModel); `RetryOptions { attempts, backoffMs, retryOn }` `:53-59`.
- Tests: `model/src/__tests__/combinators.spec.ts:19-219` (retry, open-retry, failover w/ serving adapter's normalize, streaming failover, never-on-abort, tap swallows errors, transient classifier, image retry).
- Caveats: stream-start only, no mid-stream switching; `adapterTransforms` of the primary apply to whichever serves under `withFallback` (`model/README.md` Roadmap).

```ts
import { withFallback, withRetry } from "@agentick/model";
import { openai } from "@agentick/model-openai";
import { anthropic } from "@agentick/model-anthropic";

const model = withFallback(
  withRetry(openai("gpt-4o"), { attempts: 3 }),
  anthropic("claude-sonnet-4-5"),
);
```

### 13. Typed provider errors (ADR 99): `MalformedModelOutput` / `ProviderRejected` / `StreamFailed` / `ProviderTimeout` / `ProviderAborted` — **SHIPPED**

- Default table `model/src/language-model-adapter.ts:289` (`defaultMapProviderError`), `:245` (`defaultIsAbortError`). Per-adapter `recovery-conformance.spec.ts` + `conformance.spec.ts` in all four main adapters; ai-sdk `provider-error.spec.ts`; google `provider-error.spec.ts`, `malformed-tool-call.spec.ts`.

### 14. Model lifecycle hooks: `useOnModelGenerateStart` / `useOnModelGenerateEnd` / `useTransformModelInput` — **SHIPPED**

- Impl: `compiler-react/src/react/hooks/use-on-model-generate-start.ts`, `use-on-model-generate-end.ts`, `use-transform-model-input.ts`. Tests: `compiler-react/src/__tests__/tree-interceptors.spec.tsx`, `session/src/__tests__/tree-interceptors.spec.tsx`.
- DX: the transform input is a deep `ExecuteInput<LanguageModelInput>`; reshaping needs 3 levels of spread (see hook `@example`).

```tsx
import { useOnModelGenerateStart, useOnModelGenerateEnd } from "@agentick/compiler-react";
useOnModelGenerateStart(() => setThinking(true));
useOnModelGenerateEnd(() => setThinking(false));
```

## A4. Context size, tokens, cost

### 15. `useContextInfo()` → `{ contextWindow, usedTokens, utilization, estimated }` — **SHIPPED (one-tick lag)**

- Impl: `compiler-react/src/react/hooks/use-context-info.ts`; session resolves window via `effectiveModelInfo` (`session/src/harness.ts:1767`, `:3740`).
- Tests: `compiler-react/src/__tests__/use-context-info.spec.tsx:27`, `:66`; `render-context.spec.tsx:43`; `session/src/__tests__/lifecycle-bridge.spec.tsx:100`.
- Caveat: `usedTokens` / `estimated` describe the PREVIOUS request. ADR 113 (`/Users/ryan/Documents/agentick/docs/proposals/v2/blueprint/113-context-size-from-rendered-ir.md`, untracked DRAFT 2026-09-18) — pre-call estimate + convergence — is **ASPIRATIONAL**.

```tsx
import { useContextInfo } from "@agentick/compiler-react";
const { utilization = 0 } = useContextInfo();
const keep = utilization > 0.8 ? 5 : 50;
```

### 16. Model registry: `SEED_MODELS`, `mergeRegistry`, `resolveModelInfo`, `effectiveModelInfo`, `contextUtilization`, `createApp({ models })` — **SHIPPED**

- Impl: `model/src/model-info.ts:126` (seed), `:241`, `:257`, `:268`, `:305`; app option `app/src/harness.ts:431`.
- Test: `model/src/__tests__/model-info.spec.ts`. No app-level test of the `models:` option itself found.
- Caveat: seed is thin (openai gpt-4o/-mini, anthropic haiku/sonnet/3-5-sonnet/opus prefixes, gemini-2.5-flash…), numbers approximate.

```ts
import { mergeRegistry, SEED_MODELS } from "@agentick/model";
const models = mergeRegistry(SEED_MODELS, { "openai/gpt-4o": { contextWindow: 128_000 } });
const app = await createApp(<Agent />, { model: openai("gpt-4o"), models });
```

### 17. Token estimation: `estimateTokens`, `estimateTokenBreakdown` (messages vs tools), `estimateBlocks`, per-adapter `mediaTokens` — **SHIPPED**

- Impl: `model/src/token-estimate.ts:127`, `:159`, `:179`. Text = chars/4; media per-modality rates declared by each adapter's target. Test: `token-estimate.spec.ts:31-163`.

### 18. Cost — two parallel systems — **SHIPPED (both)**, see B3

- (a) `RateCard` via adapter `rates:` option + `createApp({ costResolver })` → per-tick `Cost` settled by the loop. Impl: `spec/src/data/usage-cost.ts:73`, `:188`; `app/src/harness.ts:461`. Tests: `app/src/__tests__/usage-cost.spec.tsx:107-168`; `loop-executor/src/__tests__/cost-stamping.spec.ts`; per-adapter `usage-normalization.spec.ts` (rates land on target).
- (b) `estimateCost(usage, target)` over `SEED_PRICING` (float USD). Impl: `model/src/pricing.ts:89`; used by telemetry `app/src/telemetry-defaults.ts:254`. Test: `pricing.spec.ts`.

```ts
openai("gpt-4o", {
  rates: {
    id: "openai:gpt-4o@2026-07-01",
    currency: "USD",
    perMTok: { input: 2_500_000, output: 10_000_000 },
  },
});
```

## A5. Prompt caching

### 19. `<Section cache={{ ttlMs }}>` / `<Message cache>` + `applyCacheSupport` screen — **SHIPPED on native Anthropic only**

- Props: `compiler-react/src/react/components/section.tsx:40`, `message.tsx:34`. Screen: `model/src/cache-support.ts` (target without `explicit` declines ALL boundaries; with it, enforces longest-TTL-first + `maxBoundaries`).
- Anthropic declares `explicit: { kind: "breakpoint", maxBoundaries: 4 }` (`model-anthropic/src/anthropic-adapter.ts:285-290`). Tests: `anthropic-executor.spec.ts:447`, `:491`, `:532`, `:904`, `:933`; `cache-declaration.spec.ts:6`; `model/src/__tests__/cache-support.spec.ts`, `cache-hints.spec.ts`.
- OpenAI (`openai-adapter.ts:305`) and Google (`google-adapter.ts:298`) declare no `explicit` → boundaries declined (they cache automatically / implicitly). ai-sdk declares no `cache` → declined, **even when the handle is `@ai-sdk/anthropic`**.
- Per-block override: `providerMetadata.anthropic.cacheControl`; per-tool: `ProviderToolOptions.anthropic.cache_control`.

```tsx
import { Section } from "@agentick/compiler-react";
<Section id="policy" cache={{ ttlMs: 60 * 60_000 }}>
  {longPolicyText}
</Section>;
```

## A6. Provider features

### 20. Provider-executed tools: `<ProviderTool provider type name config />` — **PARTIAL**

- Impl: `compiler-react/src/react/components/provider-tool.tsx:25`; projection `buildProviderTools` (`model/src/canonical-projection.ts`).
- Anthropic: works (web search, citations, `executedBy`) — `model-anthropic/src/__tests__/provider-web-search.spec.ts`. Google: grounding mapped — `google-executor.spec.ts:1144`. OpenAI: suspect (B8), test `openai-executor.spec.ts:473-499`. ai-sdk: never forwarded, by design (README "honest gaps"; test asserts no leak).

```tsx
import { ProviderTool } from "@agentick/compiler-react";
<ProviderTool
  provider="anthropic"
  type="web_search_20250305"
  name="web_search"
  config={{ max_uses: 5 }}
/>;
```

### 21. Reasoning / thinking — **PARTIAL (varies)**

- Anthropic: native signed `thinking`/`redacted_thinking` round-trip. Tests `anthropic-executor.spec.ts:569`, `:583`; `multimodal-projection.spec.ts`.
- Google: `part.thought` → reasoning, `thoughtSignature` round-trip. Tests `google-executor.spec.ts:393`, `:422`, `:475`, `:554`; `MISSING_THOUGHT_SIGNATURE` → `MalformedModelOutput` `:99`.
- OpenAI native: reads `reasoning_content` (vLLM/DeepSeek convention) and `<think>` tags only; `reasoning_tokens` counted; **replayed reasoning part dropped** (`model-openai/src/__tests__/silent-drops.spec.ts:41`, expects `["video","reasoning"]`). Tests `openai-executor.spec.ts:242`, `:279`.
- AI SDK: reasoning stream parts mapped, reasoning part replayed (`ai-sdk-adapter.ts` mapChunk `reasoning-*`).
- Enabling is provider-specific `providerOptions` everywhere; no canonical knob (B12).

```ts
anthropic("claude-sonnet-4-5", {
  maxTokens: 16_000,
  providerOptions: { anthropic: { thinking: { type: "enabled", budget_tokens: 8192 } } },
});
```

### 22. Tag routing: `thinkTagTransform`, `customBlockTransform`, `StreamTagParser`, adapter options `parseThinkTags` / `customBlocks` — **SHIPPED**

- Impl: `model/src/tag-transforms.ts:101`, `:160`; `stream-tag-parser.ts`. Tests: `stream-tag-parser.spec.ts`; `customBlockTransform` has no direct suite (README admits), covered via `openai-executor.spec.ts:328`, `:374`, `anthropic-executor.spec.ts:720`, `:751`.

```ts
openai("qwen3", { parseThinkTags: true, customBlocks: { citation: {} } });
```

### 23. Media input with declared `capabilities.media` screen — **SHIPPED**

- Impl: `model/src/media-support.ts`; applied in `generate.ts:95` and executor projection. Tests: `model/src/__tests__/media-support.spec.ts`; per-provider `media-declaration.spec.ts`, `multimodal-projection.spec.ts`, `silent-drops.spec.ts`; `runMediaDeclarationCheck` in `@agentick/model/testing`.
- `MediaSource` = `base64 | url | reference` (closed set). `reference` must be resolved by adopter in a hook or it is declined.

### 24. Image / embedding / decision families (ADR 105/112): `createApp({ images, embeddings, decisions })` → `ctx.images` / `ctx.embeddings` / `ctx.decisions` — **PARTIAL**

- Impl: `app/src/harness.ts:396-403`, `:1424-1455`; typing `model-executor/src/augment.ts`; executors `model-executor/src/modality-executor.ts`; Google `google.images` / `google.embeddings` (`model-google/src/index.ts:30`, `google-modalities.ts`; defaults `imagen-4.0-generate-001`, edit `gemini-2.5-flash-image`, `gemini-embedding-001`).
- Tests: `model-executor/src/__tests__/modality-executor.spec.ts:60-194`; `gateway/src/__tests__/model-family-defaults.spec.ts:76`, `:92`; `app/src/__tests__/decisions-slot.spec.ts:46`; `model-google/src/__tests__/google-modalities.spec.ts:37-116`.
- Caveat: no test shows `ctx.images` / `ctx.embeddings` reaching a tool handler. `@agentick/model` README Roadmap still says these modalities are "not part of the contract" — stale.

```tsx
import { google } from "@agentick/model-google";
const app = await createApp(<Agent />, {
  model: google("gemini-2.5-flash"),
  images: google.images(),
  embeddings: google.embeddings(),
});
// in a tool handler: const { vectors } = await ctx.embeddings!.embed({ input: ["hello"] });
```

(`EmbedResult` field name not verified — check `spec/src/data/modalities.ts` before publishing that comment.)

### 25. BYO provider: `defineLanguageModelAdapter` — **SHIPPED**

- Impl: `model/src/language-model-adapter.ts:212`; six required members (`prepareRequest`, `send`, `mapChunk`, `reconstructRaw`, `normalize`, + identity), optional `openStream`/`project`/quirk hooks. Certification via `runExecutorConformance` (`@agentick/spec-conformance`); no standalone adapter conformance suite (README admits).

### 26. Test doubles: `scriptedAdapter` (`@agentick/model/testing`), `FakeLanguageModelExecutor` (`@agentick/model-executor`) — **SHIPPED**

- `scriptedAdapter(text, { chunks, failures, cause, provider, tagOutput, thinkTags, target })` — text only (`model/src/testing/scripted-adapter.ts:25-56`). Tool-call scripting requires `FakeLanguageModelExecutor` (`model-executor/src/fake-language-model-executor.ts:158`, `:258`) — B10.

```ts
import { scriptedAdapter } from "@agentick/model/testing";
const app = await createApp(<Agent />, { model: scriptedAdapter("done", { failures: 2 }) });
```

## A7. Adapter packages

| Package                     | Factory                                                                           | Impl                                           | Published?             |
| --------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------- | ---------------------- |
| `@agentick/model-anthropic` | `anthropic(model?, options?)`                                                     | `model-anthropic/src/anthropic-adapter.ts:258` | yes                    |
| `@agentick/model-openai`    | `openai(model?, options?)` (Chat Completions)                                     | `model-openai/src/openai-adapter.ts:276`       | yes                    |
| `@agentick/model-google`    | `google(model?, options?)` + `.images` / `.embeddings`; `sanitizeSchemaForGemini` | `model-google/src/google-adapter.ts:243`       | yes                    |
| `@agentick/model-ai-sdk`    | `aisdk(model, options?)`                                                          | `model-ai-sdk/src/ai-sdk-adapter.ts:200`       | yes (peer `ai ^5.0.0`) |
| `@agentick/model-chatjimmy` | `chatjimmy(model="llama3.1-8B", options?)`                                        | `model-chatjimmy/src/chatjimmy-adapter.ts:142` | **no**                 |
| `@agentick/model-typesafe`  | `typesafe.decisions(model?, options?)`                                            | `model-typesafe/src/typesafe-decisions.ts:56`  | **no**                 |

Adapter options (native): `clientOptions`, `client`, `stream`, `parseThinkTags`, `customBlocks`, `target`, `rates`, `providerOptions`; Anthropic adds `maxTokens` (default 4096). ai-sdk: `target`, `rates`, `providerOptions` only (handle is the client). Env fallbacks: `ANTHROPIC_API_KEY`/`ANTHROPIC_BASE_URL`; `OPENAI_API_KEY`/`OPENAI_BASE_URL`; `GOOGLE_API_KEY`/`GEMINI_API_KEY`/`GOOGLE_GENAI_BASE_URL`. SDK clients lazily constructed.

### 27. `@agentick/model-chatjimmy` — **SHIPPED in code, UNPUBLISHED**

- What it is: adapter for chatjimmy.ai, the public front for Taalas's hardware-embodied Llama 3.1 8B. One `fetch`, no SDK, no auth, text only; tools + `responseFormat` dropped; `<|stats|>{…}<|/stats|>` trailer parsed into `result.finishMetadata.chatjimmy` (`stats-trailer.ts`).
- Tests: `model-chatjimmy/src/__tests__/chatjimmy-adapter.spec.ts` (11 cases), `conformance.spec.ts`.
- Absent from both version groups in `/Users/ryan/Documents/agentick/pnpm-workspace.yaml` (lines 52-65 array, 116-129 lane map) → does not version/publish, though its README says `npm install`.

### 28. `@agentick/model-typesafe` — **SHIPPED in code, UNPUBLISHED**

- TypeSafe.ai `DecisionModelAdapter` (ADR 112): state + typed questions (`decisions.noul/choice/score` from `@agentick/spec`) → typed answers with probabilities + confidence. Tests `model-typesafe/src/__tests__/typesafe-decisions.spec.ts:23`, `:63`, `:79`, `:88`. Also missing from `pnpm-workspace.yaml`.

```ts
import { decisions } from "@agentick/spec";
import { typesafe } from "@agentick/model-typesafe";
const { answers } = await typesafe.decisions().decide({
  state: "Charged twice for March.",
  questions: { spam: decisions.noul("Is this unsolicited?") },
});
answers.spam.probability;
```

## A8. `@agentick/eval`

### 29. `defineEval` / `.matrix` / plugins / reports — **SHIPPED**

- `defineEval` `eval/src/define-eval.ts:27` — returns a callable; `app` is a thunk (fresh app per run). Assertions record into a ledger (no throw): `t.send`, `t.expect`, `t.score`, `t.completed`, `t.calledTool(name, { input, isError })`, `t.notCalledTool`, `t.noFailedActions`, `t.result` (`eval/src/types.ts:319-382`).
- `.matrix(axes, { trials, concurrency, k })` `types.ts:166-186`; `passAtK` `stats.ts:23`, `aggregate`, `cellStats`; `formatResult` `report.ts:16`, `formatMatrix`; `renderHtmlReport` `html-report.ts:329`; `registerEvalPlugin` / per-definition `plugins`.
- Plugins (subpaths): `@agentick/eval/plugins/judge` → `judge({ generate: (prompt) => Promise<string> })` adds `t.judge(rubric)` (`plugins/judge.ts:86`); `@agentick/eval/plugins/workspace` → `t.sh` / `t.file` (`plugins/workspace.ts:62`).
- Tests: `define-eval.spec.tsx`, `matrix.spec.tsx`, `plugins.spec.tsx:66-132`, `stats.spec.ts`, `html-report.spec.ts` (27 `it` total).
- Not built (index doc): cassette record/replay, cost accounting beyond scores, fixture/tool-stub injection. Not in `website/typedoc.json` / `PACKAGE_GROUPS`.

```tsx
import { defineEval } from "@agentick/eval";
import { createApp } from "@agentick/app/react";
import { openai } from "@agentick/model-openai";

export const e = defineEval<{ model?: ReturnType<typeof openai> }>({
  description: "uses the tool",
  app: (o) => createApp(<Agent />, { model: o?.model ?? openai("gpt-4o-mini") }),
  async test(t) {
    await t.send("What is 4712 × 3391?");
    t.calledTool("multiply");
  },
});
const grid = await e.matrix({ model: [openai("gpt-4o-mini"), openai("gpt-4o")] }, { trials: 3 });
```

Note: eval README quickstart uses `createTool({ inputSchema })` — correct (`compiler-react/src/react/create-tool.tsx:62`). Root CLAUDE.md "Stateful Tool Pattern" uses `input:` — wrong.

---

## Provider support matrix

✅ implemented + stub-tested · ◐ partial (caveat) · ✗ not supported. None verified live.

| Feature                                   | Anthropic (native)              | OpenAI (native, Chat Completions)                           | Google (native, Gemini + Vertex)         | AI SDK bridge                         | ChatJimmy        |
| ----------------------------------------- | ------------------------------- | ----------------------------------------------------------- | ---------------------------------------- | ------------------------------------- | ---------------- |
| Streaming                                 | ✅                              | ✅ (`stream_options.include_usage`)                         | ✅                                       | ✅ (`fullStream`)                     | ✅ (parity only) |
| Function tools                            | ✅                              | ✅                                                          | ✅                                       | ✅                                    | ✗ dropped        |
| Canonical `toolChoice`                    | ✅                              | ✅ (`openai-executor.spec.ts:626`)                          | ✅ (→ `functionCallingConfig`)           | ✅                                    | ✗                |
| Image input                               | ✅ base64/url                   | ✅ url/base64                                               | ✅ base64/url (+`gs:` Vertex)            | ◐ forwarded unscreened                | ✗                |
| Document/PDF input                        | ✅ base64/url                   | ◐ base64 / `file_id` (reference); no URL                    | ✅                                       | ◐ as `file` part                      | ✗                |
| Audio / video input                       | ✗ declared-dropped              | ◐ audio base64 only; video ✗                                | ✅ both                                  | ◐ as `file` part                      | ✗                |
| Explicit cache breakpoints (`cache` prop) | ✅ ≤4, TTL-ordered              | ✗ declined (auto caching)                                   | ✗ declined (implicit caching)            | ✗ declined even for Anthropic handles | ✗                |
| Cache tokens in usage                     | ✅ folded as subset             | ✅ `cached_tokens`                                          | ✅ `cachedContentTokenCount`             | ✅ 1:1                                | n/a              |
| Reasoning output                          | ✅ signed round-trip            | ◐ `reasoning_content`/`<think>` only; replay dropped        | ✅ `thought` + `thoughtSignature`        | ✅ reasoning parts                    | ✗                |
| Native structured output                  | ✗ dropped                       | ✅ `json_object` / `json_schema` (`strict:true` hard-coded) | ✅ `responseMimeType` + `responseSchema` | ✗ dropped                             | ✗                |
| Provider-executed tools                   | ✅ web search + citations       | ◐ suspect (B8)                                              | ✅ grounding                             | ✗ by design                           | ✗                |
| Citations / sources                       | ✅                              | unknown                                                     | ✅ (`reference-source-e2e.spec.ts`)      | ◐ whole-response, no spans            | ✗                |
| Image generation / embeddings             | ✗                               | ✗                                                           | ✅ `google.images` / `google.embeddings` | ✗                                     | ✗                |
| Default model                             | `claude-3-5-sonnet-latest` (B9) | `gpt-4o-mini`                                               | `gemini-2.5-flash`                       | n/a (handle)                          | `llama3.1-8B`    |
| Published                                 | yes                             | yes                                                         | yes                                      | yes                                   | **no**           |

Test coverage note: OpenAI `json_schema` wire shape and Google `responseSchema` wire shape have NO test (only `silent-drops.spec.ts:44` checks `{type:"json"}` isn't dropped on OpenAI).

---

# B) DX LEDGER

### B1. The headline component doesn't exist and docs keep citing it — **HIGH**

- Where: "per-tick `<Model>`" in `app/src/harness.ts:374`; `rates`/`providerOptions` JSDoc of all four adapters (e.g. `model-openai/src/openai-adapter.ts:193`, `:207`); model-anthropic + model-ai-sdk READMEs ("ride the per-tick `<Model>` cascade for free"); `spec/src/data/declarations.ts:869`; `use-on-model-generate-start.ts`, `use-transform-model-input.ts` docs. No `Model` export anywhere; `use-model-registration.ts:30` calls it deferred. Meanwhile lowercase `<model id>` typechecks and is inert (A1.6).
- Fix: ship `Model` in compiler-react on top of `useModelRegistration` with the app's adapter→executor builder exposed via the model bridge; make `id`/`ref` on `<model>` a compile diagnostic (or delete them).

```tsx
<Model model={openai("gpt-4o-mini")} temperature={0.2}>
  <Summarizer />
</Model>
```

### B2. ~Seven ways to name a model, accepting different types — **HIGH**

- `createApp({ model })` adapter · `createApp({ modelExecutor, target })` executor/factory · `session.model.setModel()` adapter or `RegisteredModel` · `send({ modelExecutor, target })` executor ONLY (`spec/src/protocol/session-harness.ts:341`) · `useModelRegistration()` `RegisteredModel` ONLY · `<model id>` string, inert · `generate({ model })` adapter. No model on `createSession`. The builder that makes `setModel(adapter)` work is `private` (`app/src/harness.ts:1009`).
- Fix: accept `LanguageModelAdapter` at every seam; wrap internally; drop `modelExecutor` from `SendInput`.

```ts
session.send({ messages, model: openai("gpt-4o-mini") });
useModelRegistration("cheap", openai("gpt-4o-mini"));
await app.createSession({ model: anthropic("claude-sonnet-4-5") });
```

### B3. Two incompatible pricing systems; docs contradict — **HIGH**

- Adapter READMEs/JSDoc: "The framework ships **NO prices**" (`openai-adapter.ts:198`, model-anthropic README "Rates", model-ai-sdk README "Rates"). But `@agentick/model` exports `SEED_PRICING`/`SEED_MODELS` with USD numbers (`model/src/model-info.ts:126-190`), `estimateCost` uses them, and telemetry calls it (`app/src/telemetry-defaults.ts:254`). Units differ: `RateCard.perMTok` = integer micro-units (`3_000_000`), `ModelPricing.inputPerMTok` = float USD (`3`).
- Fix: one currency, one table. Derive telemetry cost from the settled `RateCard` `Cost`; delete `SEED_PRICING`/`estimateCost`/`ModelPricing` (or the reverse). Keep context-window facts in the registry, prices on `rates`.

### B4. `generate()` input verbose; no text accessor on the result — **MED**

- `LanguageModelMessage.content` must be a part array (`spec/src/protocol/executor.ts:274`); `session.send` accepts `content: string` (`session-harness.ts:518`) — two layers disagree. Result has only `output: ContentBlock[]` (`spec/src/data/execution-result.ts:47`), so every user writes a text fold — including every eval-judge wiring (`eval/src/plugins/judge.ts:78` wants `(prompt) => Promise<string>`).
- Fix:

```ts
const { text } = await generate({ model, system: "Be terse", prompt: "Explain CAP" });
generate({ model, messages: [{ role: "user", content: "hi" }] }); // string content accepted
judge({ model: openai("gpt-4o-mini") }); // judge accepts an adapter directly
```

### B5. AI SDK bridge vs native — the canonical examples pick the weaker path — **HIGH**

- Every example uses `aisdk(openai("gpt-4o-mini"))`: `/Users/ryan/Documents/agentick/example/v2-real/src/index.ts:33`, `example/v2-otto/src/index.ts:161`, `example/v2-coding-agent/src/server.ts:41`, `example/v2-coding-agent/src/eval/run.ts:34`.
- What the bridge silently loses vs native: explicit cache breakpoints (all declined, even for Anthropic handles — no `cache` capability), `responseFormat` (dropped, `TODO(trail-aisdk-experimental-output)`), provider tools (not forwarded), `executedBy` stamps, media screening (no `capabilities.media`), per-send `target.modelId` switching, stream `file`/`source` parts (ignored in `mapChunk` default arm), context window/pricing lookup quality (provider segment is `model.provider` e.g. `"openai.chat"`, which may not match `"openai/…"` registry keys — unverified). What it gains: existing `@ai-sdk/*` setup, `wrapLanguageModel` middleware, provider breadth (Bedrock, Mistral, Groq, …).
- `peerDependencies: { ai: "^5.0.0" }` (`model-ai-sdk/package.json`). I believe AI SDK 6 shipped before this date and `^5` excludes it (moderate confidence); docs reference `MockLanguageModelV2`.
- Fix: publish a "when to choose which" table; make the canonical example native; in `aisdk`, translate `CacheBoundary` → `providerOptions.anthropic.cacheControl` when `model.provider` starts with `anthropic`; map `responseFormat` → AI SDK output spec; widen peer range after testing v6.

### B6. Structured output differs silently per provider — **HIGH**

- `responseFormat` dropped on Anthropic, ai-sdk, chatjimmy; `generateObject` then only validates prose. `model-anthropic/src/__tests__/silent-drops.spec.ts:48` literally pins "an adopter asks for JSON and gets prose, with no error". Anthropic target has no `supportsJsonSchema` (`anthropic-adapter.ts:269-293`). I believe Anthropic shipped native structured outputs in late 2025, so this gap is closable (moderate confidence).
- Fix: `generateObject` auto-falls back to the terminal-tool strategy `send({ output })` already uses when `target.capabilities.supportsJsonSchema !== true`; at minimum emit a `ctx.log` warning on drop (the `TODO(decline-reporting)` gap).

### B7. OpenAI sends `max_tokens`; `strict: true` hard-coded — **HIGH**

- `model-openai/src/openai-adapter.ts:612`: `params.max_tokens = p.maxOutputTokens`. OpenAI reasoning models (o-series, GPT-5) reject `max_tokens` and require `max_completion_tokens` (high confidence). So `<model maxOutputTokens>` against `openai("gpt-5")` should 400 live; stub tests can't catch it.
- `:631-637` hard-codes `strict: true` on `json_schema`; strict mode requires every property `required` + `additionalProperties:false`, so a Zod schema with `.optional()` likely 400s (moderate confidence).
- Fix: emit `max_completion_tokens`; add `strict?: boolean` to `ResponseFormat` or normalize the schema for strict mode.

### B8. OpenAI provider tools likely invalid on Chat Completions — **MED (moderate confidence)**

- `buildOpenAIProviderTools` casts `{ type: "web_search_preview", … } as unknown as ChatCompletionTool` (`openai-adapter.ts:896-900`). `web_search_preview` / `code_interpreter` are Responses-API tool types; Chat Completions exposes search via `web_search_options` on search models. Only test is a request-shape assertion (`openai-executor.spec.ts:473-499`). README/JSDoc advertise it.
- Fix: ship a Responses-API adapter (`openai.responses("gpt-5")`), or map `web_search` → `web_search_options` and reject other types with a diagnostic.

### B9. Stale / broken defaults — **MED**

- `anthropic()` with no arg → `claude-3-5-sonnet-latest` (`anthropic-adapter.ts:211`); I believe that model is retired (moderate confidence). Default `max_tokens` 4096 (`:210`); `contextWindow` hard-coded 200k and `maxOutputTokens` 8192 for every model (`:291-292`), whereas Google consults the catalog (`google-adapter.ts:250`).
- model-anthropic README thinking example (`budget_tokens: 8192`, no `maxTokens`) yields `max_tokens` 4096 < `budget_tokens` → Anthropic rejects (high confidence in the constraint). Same pattern in model-ai-sdk README / JSDoc (`budgetTokens: 8192`) — depends on the AI SDK's own default; unknown.
- Fix: require the model argument (no default id); resolve window / max output from the catalog like Google; correct the example to include `maxTokens: 16_000`.

### B10. Testing an agent with tool calls takes ~30 lines of boilerplate — **MED**

- `scriptedAdapter` scripts text only. `FakeLanguageModelExecutor` needs 4 substrate objects + a `specVersion` literal + the tool call written twice (`tool_use` block AND `toolCalls`) — `eval/src/__tests__/define-eval.spec.tsx:68-100`.
- Fix:

```ts
scriptedAdapter([
  { toolCall: { name: "calculator", input: { expression: "47*23" } } },
  "47 × 23 = 1081.",
]);
```

### B11. JSDoc / README claims that are false — **MED**

- `aisdk` + `openai` JSDoc: pass the adapter to "the app's `modelExecutor:` slot" (`model-ai-sdk/src/ai-sdk-adapter.ts:188-190`; `model-openai/src/openai-adapter.ts:263-264`). The app THROWS on that (`app/src/harness.ts:1372`).
- `createApp({ models })` JSDoc: "merge adapter fragments (`openaiModels`, …)" (`app/src/harness.ts:429`). No such export exists anywhere.
- `model/README.md` "Verified by": "per-provider `responseFormat` translation are covered in the provider packages' executor suites" — false; no OpenAI/Google test asserts `json_schema`/`responseSchema` wire output.
- `model/README.md` names the same seam both `onModelGenerate` and `onBeforeModelGenerate` hook.
- `model/README.md` Roadmap "Modalities beyond text … not part of the contract" — stale since ADR 105 (`ImageModelAdapter`, `EmbeddingModelAdapter`, `withRetry` overloads, `google.images`).
- `model-ai-sdk/README.md` "What crosses the bridge": two table rows (`reasoning`, `tool_use/tool_result`) spilled inside the `[!IMPORTANT]` callout — renders broken.
- Root `/Users/ryan/Documents/agentick/CLAUDE.md` references an `agentick` metapackage; `packages/agentick/` contains no `package.json` (only `node_modules` + a tsbuildinfo).
- Root CLAUDE.md stateful-tool example uses `createTool({ input })`; real option is `inputSchema`.
- `@agentick/eval` judge doc says score label `judge:<rubric>`; code uses `` `judge: ${rubric}` `` (with a space) — trivial.
- Fix: correct each; the site should link package READMEs only after they are fixed.

### B12. No canonical reasoning knob — **MED**

- Spelled per provider: `anthropic: { thinking: { budget_tokens } }` (native) vs `anthropic: { thinking: { budgetTokens } }` (via ai-sdk) vs `openai: { reasoning_effort }` vs `google: { thinkingConfig }`. Every other generation knob is canonical (`buildParameters`).
- Fix: `<model reasoning={{ effort: "high" }} />` (and `createApp`/send equivalent), translated per adapter; `providerOptions` still wins.

### B13. Unpublished packages next to published ones — **LOW**

- `model-chatjimmy`, `model-typesafe` not in `pnpm-workspace.yaml` yet READMEs say `npm install` and they are not `private: true`. `@agentick/eval` versions/publishes but isn't in `website/typedoc.json` or `PACKAGE_GROUPS` (only an "Evals" nav link, `website/.vitepress/config.mts:311`).
- Fix: register or mark `private`; don't list chatjimmy/typesafe on the site unless they ship.

### B14. `useContextInfo` lags a tick and the name hides it — **LOW**

- `usedTokens`/`estimated` describe the previous request (`use-context-info.ts:74-77`); a first-tick render sees `usedTokens: 0`.
- Fix: until ADR 113 lands, name it honestly: `{ contextWindow, lastRequest: { inputTokens, estimated } }`.

### B15. Tool `_summary` narration on by default, costs tokens every tool tick — **LOW**

- Documented only in `model/README.md` narration section; opt-out `createApp({ narrate: false })` (`app/src/harness.ts:698`). A React developer won't expect a hidden schema property injected into every tool.
- Fix: default off, or document on the site's Tools page, not just the model README.

### B16. Six nouns for "the model" — **MED**

- `<model>` intrinsic (generation config), `model:` app option (adapter), `ModelDeclaration` (IR), `RegisteredModel` (executor+target), `ExecutionTarget` (identity/capabilities), `ActiveModel` (render projection). The lowercase `<model>` is really generation config, not a model.
- Fix: public docs teach two concepts — the adapter value and `<Model>`; rename the lowercase intrinsic `<generation-config>` (or fold its knobs into `<Model>` props) so the concept stops colliding.

### B17. Anthropic dialect requires `project` override; provenance breaks — **LOW** (adopter-of-internals only)

- `buildMessageProvenance` mirrors the canonical walk; Anthropic overrides `project`, so provenance names wrong entries there (`model/README.md` WARNING). Fix: adapters that override `project` emit origins (the README's own stated contract), or provenance derives from the adapter's projection.

### B18. `generate()` path skips executor hooks — **LOW**

- `onBefore/AfterModelProviderRequest` and chunk interceptors fire only on the executor path (`model/src/generate.ts` header). Users moving code from `generate()` into an app get different interception behavior. Fix: state it on the site next to `generate`, recommend `tapModel` for both.
