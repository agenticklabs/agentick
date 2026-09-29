# @agentick/model

**A model adapter is a plain object, not a subclass.** This package owns everything between a provider SDK and the rest of the framework: the `LanguageModelAdapter` contract, the canonical projection that turns a compiled tree into a provider request, the streaming delta fold, and the standalone `generate()` / `generateStream()` / `generateObject()` helpers.

That plainness is the bet. An adapter is Promise/AsyncIterable-shaped with zero Effect and zero substrate, so the same object a session drives through [@agentick/model-executor](../model-executor) also runs on its own with three lines and no framework. Everything else follows: resilience and routing are function composition (`withRetry`, `withFallback`, `tapModel`) rather than configuration; bringing a new provider means writing six functions; and there is exactly **one** normalization step between the SDK and everything downstream.

## Install

```bash
npm install @agentick/model @agentick/model-openai
```

Subpaths: `/testing` (`scriptedAdapter` and `scriptedDecisions`, the canonical adapter doubles).

## Quick start

No app, no session, no substrate — an adapter and a call:

```ts
import { generate } from "@agentick/model";
import { openai } from "@agentick/model-openai";

const result = await generate({
  model: openai("gpt-4o"),
  messages: [
    {
      role: "user",
      content: [{ type: "text", text: "Summarize the CAP theorem in two sentences." }],
    },
  ],
});

result.output; // ContentBlock[] — the normalized assistant content
result.stopReason; // "end" | "tool_use" | "max_tokens" | ...
result.usage; // UsageStats — optional; a provider that reports nothing reports nothing
```

> [!IMPORTANT]
> `generate` and `generateStream` are **single-shot**: one provider call in, one normalized result out. Tools are advertised, but tool calls come back on the result **unexecuted** — the loop belongs to [@agentick/model-executor](../model-executor) and [@agentick/session](../session), not here.

## Streaming

`generateStream` returns the delta stream and the eventual result side by side. The stream is the same canonical vocabulary the executor emits, because it runs the same fold:

```ts
import { generateStream } from "@agentick/model";
import { openai } from "@agentick/model-openai";

const handle = generateStream({
  model: openai("gpt-4o"),
  messages: [{ role: "user", content: [{ type: "text", text: "Write a haiku about b-trees." }] }],
});

for await (const delta of handle.stream) {
  if (delta.type === "content-delta") process.stdout.write(delta.delta);
  if (delta.type === "reasoning-delta") process.stderr.write(delta.delta);
}

const final = await handle.result; // resolves once the stream is drained
```

`handle.result` resolves only after the stream is consumed — the fold needs every delta — and rejects if the provider stream throws. Consuming the stream and ignoring `result` never produces an unhandled rejection.

## Structured output

`generateObject` sets a `json_schema` response format from any Standard Schema, then parses and validates the model's text:

```ts
import { generateObject, GenerateObjectError } from "@agentick/model";
import { openai } from "@agentick/model-openai";
import { z } from "zod";

const Invoice = z.object({ total: z.number(), currency: z.string() });

try {
  const { object, result } = await generateObject({
    model: openai("gpt-4o"),
    schema: Invoice,
    messages: [{ role: "user", content: [{ type: "text", text: "Parse: $42 USD" }] }],
  });
  object.total; // 42 — typed and validated
  result.usage; // the underlying execution result rides along
} catch (cause) {
  if (cause instanceof GenerateObjectError) {
    cause.text; // the raw text the model produced
    cause.issues; // Standard Schema issues ([] for a JSON parse failure)
  }
}
```

Any Standard Schema works — zod, effect/schema, or a raw `jsonSchema()` from [@agentick/spec](../spec). Validation is the safety net, so the helper is correct even against providers that ignore the response-format directive.

> [!NOTE]
> `responseFormat` maps natively on OpenAI and Google. Anthropic and the AI SDK adapter currently drop the canonical knob — validation still catches non-adherence, but prompt the JSON contract explicitly on those providers.

## Multimodal

Images, documents, audio and video are **wire-native parts**, not pre-flattened strings. Each adapter projects the `MediaSource` to its provider's own representation:

```ts
import { generate } from "@agentick/model";
import { openai } from "@agentick/model-openai";

const result = await generate({
  model: openai("gpt-4o"),
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "What's in this chart, and summarize the attached PDF." },
        { type: "image", source: { type: "url", url: "https://example.com/chart.png" } },
        {
          type: "document",
          source: { type: "base64", data: pdfBase64, mimeType: "application/pdf" },
          mediaType: "application/pdf",
        },
      ],
    },
  ],
});
```

A `MediaSource` is `base64` | `url` | `reference` (an id in the **adopter's** namespace) — three kinds, and the set is **closed**.

`s3` and `gcs` used to sit alongside them and are deleted, not deprecated: the framework only ever re-concatenated their fields into a URI (`gs://${bucket}/${object}`), so an app decomposed a URI purely so the framework could put it back together. And the set had no closure — R2, Azure Blob, MinIO, IPFS and `file:` were all equally entitled, each a breaking change plus four adapter arms. A `url` carries any of them as a scheme, and `capabilities.media.urlSchemes` says which schemes a target can actually fetch. Adding a vendor is now data, not a release. All four modality parts carry one, so nothing is flattened to a string before an adapter sees it — the projection preserves sources that have no lexical form, and the adapter declines what its provider cannot fetch rather than emitting an invalid URL. Replayed model output round-trips through the same set: a `generated_image` block projects back to an `image` part with a `base64` source, a `generated_file` to a `document` with a URL source. Per-provider support is documented in each adapter's README.

`reference` is the one source the framework **cannot** resolve: `fileId` is meaningful only to the adopter's own storage. Resolve it in a `onModelGenerate` hook — swap it for a `url` (any scheme your provider declares) or a `base64` source — or accept that adapters will decline it.

## Bring your own provider

`defineLanguageModelAdapter` is the blessed constructor. Six functions are the whole round trip; everything else is an optional quirk hook with a supplied default.

```ts
import { defineLanguageModelAdapter, type StreamAccumulatorView } from "@agentick/model";
import { SPEC_VERSION, type AdapterDelta, type LanguageModelExecutionResult } from "@agentick/spec";

interface EchoRaw {
  readonly text: string;
}
interface EchoRequest {
  readonly prompt: string;
}

async function* words(prompt: string): AsyncGenerator<string> {
  for (const word of prompt.split(" ")) yield `${word} `;
}

export const echo = defineLanguageModelAdapter<EchoRaw, string, EchoRequest>({
  provider: "echo",
  target: {
    kind: "language-model",
    provider: "echo",
    modelId: "echo-1",
    capabilities: { supportsTools: false, supportsStreaming: true },
  },

  // 1. canonical input → the provider's NATIVE request. Pure.
  prepareRequest: ({ targetInput }) => ({
    prompt: targetInput.messages
      .flatMap((m) => m.content)
      .map((part) => (part.type === "text" ? part.text : ""))
      .join(""),
  }),

  // 2. the two SDK calls, over that native request
  send: (request) => Promise.resolve({ text: request.prompt }),
  openStream: (request) => words(request.prompt),

  // 3. provider chunk → canonical deltas
  mapChunk: (chunk: string, accum: StreamAccumulatorView): readonly AdapterDelta[] => [
    ...(accum.textByBlock.has(0)
      ? []
      : ([{ type: "content-start", blockIndex: 0, blockType: "text" }] as const)),
    { type: "content-delta", blockIndex: 0, delta: chunk },
  ],

  // 4. final stream state → canonical raw → canonical result
  reconstructRaw: (accum) => ({ text: accum.totalText() }),
  normalize: (raw): LanguageModelExecutionResult => ({
    specVersion: SPEC_VERSION,
    output: [{ type: "text", text: raw.text }],
    stopReason: "end",
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  }),
});
```

`prepareRequest` is split from `send` deliberately: it returns the **provider-native** request object, which is what the executor's last-mile request hook gets to transform before it reaches the SDK. Omitting `openStream` declares "no streaming surface" — `defineLanguageModelAdapter` derives `supportsStreaming` from its presence.

| Member                                                                                                                              | Role                                         |
| ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `provider`, `target`                                                                                                                | Identity + self-described capabilities       |
| `prepareRequest(input)`                                                                                                             | Canonical input → provider-native request    |
| `send(request, signal)`                                                                                                             | Non-streaming SDK call                       |
| `openStream?(request, signal)`                                                                                                      | Streaming SDK call (Promise-wrapped is fine) |
| `mapChunk(chunk, accum)`                                                                                                            | Provider chunk → canonical `AdapterDelta[]`  |
| `reconstructRaw(accum, modelSeen)`                                                                                                  | Final stream state → canonical raw           |
| `normalize(raw)`                                                                                                                    | Raw → `LanguageModelExecutionResult`         |
| `project?` `adapterTransforms?` `postProcessForNormalize?` `finalizeStream?` `isAbortError?` `mapProviderError?` `extractMetadata?` | Optional provider quirks                     |

**The no-double-normalization guardrail:** `LanguageModelInput`, `AdapterDelta`, and `LanguageModelExecutionResult` are the ONLY shapes that cross between an adapter and its consumer. Nothing downstream re-derives provider shapes.

### The accumulator

`mapChunk` and `reconstructRaw` receive a `StreamAccumulatorView` — read-only accumulation state (`textByBlock`, `reasoningByBlock`, `toolCalls`, `openBlocks`, `totalText()`, `toContentBlocks()`), plus exactly three writable slots: `stopReason` and `usage` for providers that learn them late, and `providerExtra`, a scratch field nothing else touches.

`defaultFinalizeStream(accum)` is the end-of-stream finalization as an executable value, so an override composes with it instead of re-rolling it:

```ts
import { defaultFinalizeStream, type StreamAccumulatorView } from "@agentick/model";
import type { AdapterDelta } from "@agentick/spec";

function finalizeStream(accum: StreamAccumulatorView): readonly AdapterDelta[] {
  accum.stopReason = "max_tokens"; // a trailer the provider only sends at the end
  return defaultFinalizeStream(accum);
}
```

It closes open blocks, closes tool calls that never saw an explicit end, emits `message-end`, and synthesizes the canonical `message` summary — rolling every block's `sources` up onto the message, deduped by source id.

One raise it makes for you: a tool call whose accumulated argument buffer is non-empty and unparseable throws `MalformedModelOutput` at finalize — the model's own garbage never silently becomes a `{}` dispatch, on any adapter, with no adapter code.

### Error classification

Everything downstream of an adapter — the failed-tick retry policy, `stopCause`, every log line and UI — reads one typed vocabulary, the `ExecuteError` family. Your provider's failure shapes map into it through ONE pure function:

| Class                  | Means                                                         | Downstream handling                                      |
| ---------------------- | ------------------------------------------------------------- | -------------------------------------------------------- |
| `MalformedModelOutput` | The generation is unusable (bad tool JSON, malformed finish)  | Retried by the bundled `tickFailurePolicy` — see below   |
| `StreamFailed`         | The stream died mid-flight                                    | Retryable by policy opt-in (`{ StreamFailed: 1 }`)       |
| `ProviderTimeout`      | The call exceeded a deadline                                  | Same opt-in story                                        |
| `ProviderRejected`     | The provider said no (4xx/5xx, auth, quota); carries `status` | Stops — retrying a deterministic rejection reproduces it |
| `ProviderAborted`      | Someone cancelled                                             | Not a failure; the run ends `canceled`                   |

The load-bearing line is `MalformedModelOutput` vs `ProviderRejected`: _the request was fine but the output is garbage_ (re-roll the dice) vs _the request is the problem_ (retrying burns money). Only the adapter can tell them apart, which is why classification lives here.

**Classify the shapes you recognise; delegate the rest.** `mapProviderError` REPLACES the executor's table rather than extending it, so always end with the exported default:

```ts
import { defaultMapProviderError } from "@agentick/model";
import { MalformedModelOutput, type ExecuteErrorChannel } from "@agentick/spec";

function mapProviderError(cause: unknown): ExecuteErrorChannel {
  if (isMyProvidersInvalidToolInput(cause)) return new MalformedModelOutput({ cause });
  return defaultMapProviderError(cause); // abort → timeout → status → StreamFailed
}
```

Gotchas the shipped adapters already paid for:

- **Provider SDK error classes don't assign `name`** — `APIConnectionTimeoutError` reports `name === "Error"`. Match `constructor.name`, not `name` (`defaultIsAbortError` / the default timeout arm both do).
- **Don't regex the `message` for classification** — `/timed out/` on a 504's message would steal it from `ProviderRejected` and lose its `status`.
- **Finish-reason malformation can't ride `mapProviderError`** — a finish reason arrives on a _successful_ response. Raise from `finalizeStream`/`normalize` instead (Google's `MALFORMED_FUNCTION_CALL` does exactly this); the executor's finalize catch classifies the raise, and an already-typed `ExecuteError` passes through unwrapped.
- **Streaming error _parts_** (a provider that reports failure as a delta, not a rejection): record the native error in your serving state and throw it from `finalizeStream` — the finalize raise IS the failure channel; no delta-pipeline machinery.

Skipping all of this is legal: every failure still exits typed via the default table, and the accumulator's finalize raise covers unparseable tool JSON with zero adapter code. What an unmapped adapter loses is its provider's _specific_ shapes — they land in `StreamFailed`, which the bundled retry policy doesn't touch. The conformance suite is where this obligation is enforced: `runExecutorConformance` requires an `errorFixtures` entry per `ExecuteError` tag — provider-native fixtures or an explicit `"not-applicable"` — so the decision is made consciously per class ([@agentick/spec-conformance](../spec-conformance)). The consuming configs (`tickFailurePolicy` in both forms, `maxConsecutiveFailedTicks`) are documented in [@agentick/session](../session#retrying-a-failed-tick).

## Combinators

Adapters are values, so resilience composes:

```ts
import { withFallback, withRetry, tapModel } from "@agentick/model";
import { openai } from "@agentick/model-openai";
import { anthropic } from "@agentick/model-anthropic";

const resilient = withFallback(
  withRetry(openai("gpt-4o"), { attempts: 3 }), // 429/5xx/network, jittered backoff
  anthropic("claude-sonnet-4-5"), // engages when the primary fails to start
);

const observed = tapModel(resilient, {
  onCall: (_request, target) => console.log("→", target.modelId),
  onResult: (r) => console.log("←", r.usage?.totalTokens),
});
```

The streaming boundary is the first chunk. `withRetry` retries the non-streaming call and the stream **start** (open plus first pull — generator-shaped adapters only surface start failures on the first pull); once a chunk has been observed, errors propagate. `withFallback` engages the next adapter when the current one fails to start, and **never on abort**. Neither switches mid-stream, so no partial output is ever replayed.

Failover is per-adapter all the way down: each adapter runs its own `prepareRequest` (native requests are not portable), and the serving adapter's `mapChunk` / `reconstructRaw` / `normalize` handle its own output. Per-execution serving state is keyed off the accumulator, so one composite serves concurrent executions.

`tapModel` is observation only — tap callbacks that throw are swallowed and never break the pipeline.

### Which layer retries what

Three retry layers exist, each owning a different failure shape — a layer that defaults must assume the layers below already defaulted, so none of them overlap:

| Layer                                           | Owns                                                                            | Default                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Provider SDK (`clientOptions`)                  | 408/429/5xx with `Retry-After`-honoring backoff, per HTTP request               | ON — Anthropic/OpenAI SDKs retry twice; ai-sdk `maxRetries: 2` |
| `withRetry`                                     | The same transient class, when the SDK default is not enough; stream START only | opt-in composition                                             |
| Tick retry (`tickFailurePolicy`, session-level) | Failures no HTTP layer can replay: malformed model output, mid-stream death     | ON for `MalformedModelOutput`, once                            |

A 429 killing a run means the SDK's retries were exhausted — reach for `clientOptions.maxRetries` or `withRetry`, never `tickFailurePolicy`: the tick loop re-issues immediately (no backoff, no `Retry-After`), and a tick re-renders and re-bills full context — the right price for a garbage generation, the wrong one for "wait 800ms and resend." The inverse also holds: once a stream has produced a chunk, only the tick layer can retry it (`{ StreamFailed: 1 }` as policy), because no lower layer replays a started stream.

## Projection — what the model actually sees

`defaultProject` folds a compiled tree into a `LanguageModelInput`. The fold law is short, and most of it is about what the fold does NOT do:

- `system` entries merge, **in order**, into one leading system message. That is the only collapsing step, and it exists because two of the three providers take system as a separate request parameter rather than a positioned message.
- **Every other entry keeps its index.** An entry's position in `tree.context.entries` is its position in `messages`. Nothing is hoisted, filtered, or reordered — a `<Section>` written below `<Timeline />` is the last message the model receives.
- Model-exposed tool declarations become `tools[]`; provider-executed tools become the sibling `providerTools[]`.
- **Adjacent TEXT parts of one message join with a blank line.** A provider is free to concatenate a message's text parts with no separator of its own, so two blocks arrive welded together — `# A\nfirst` running straight into `# B\nsecond`. `joinTextParts` puts the separator in at the point the parts meet, which is also what the string exit has always done (`blocksToText` joins blocks with `\n\n`). The join **stops at a boundary**: a part carrying `cache` marks a position in the prompt text, and a part carrying `providerOptions` / `providerMetadata` carries knobs scoped to itself, so such a part neither absorbs nor is absorbed. Blocks are still individually attributable in the IR; they are simply not separately addressable at the wire.

The parts are exported individually so a custom projection stays aligned with the canonical one: `buildMessages`, `buildTools`, `buildProviderTools`, `buildParameters`, `messagePartFromBlock`, `joinTextParts`, `textRuns`.

### Semantic roles and where they are lowered

`MessageEntry.role` is an open string — an application can tag its own turns. A provider request has a fixed set of slots. The two meet in exactly one place, and it is a check, not a cast: `canonicalRole` narrows to the closed vocabulary and throws `UnknownMessageRoleError` on anything else.

The fold keeps `grounding` and `event` intact rather than collapsing them, because an adapter may have a slot for them. Each adapter lowers at its own boundary with `lowerSemanticRole` and a table that is total over the role union — so a role added upstream breaks every adapter at compile time instead of silently arriving as a human turn:

| semantic role | OpenAI      | Anthropic | Google |
| ------------- | ----------- | --------- | ------ |
| `grounding`   | `developer` | `user`    | `user` |
| `event`       | `user`      | `user`    | `user` |

`developer` is OpenAI's sanctioned non-user instruction channel and is legal mid-stream, which is what `grounding` needs. Where a provider has no such role, what keeps a grounding message from reading as something the human typed is the structure already in its content — the section lowering the compiler applied. An `event` is a record rather than an instruction, so it stays on `user` everywhere.

### Media fidelity — what reaches the provider, and what you are told

Every modality part carries a `MediaSource`: `base64` | `url` (any scheme) | `reference`. Nothing is flattened to a string before an adapter sees it, so a source with no lexical form survives the trip.

A target **declares** which kinds it carries, per modality, and the framework enforces it immediately before the adapter builds its request:

```ts
capabilities: {
  media: { image: ["base64", "url"], document: ["base64", "url"] },
  //       ^ audio and video ABSENT — this target carries neither
  urlSchemes: ["https", "http", "data", "gs"], // Vertex reads Cloud Storage natively
}
```

Absent `media` means **undeclared** — nothing is screened, never "carries nothing". Present means **complete**: a modality with no entry carries nothing. `urlSchemes` defaults to `["http", "https", "data"]`.

Why a declaration rather than letting each adapter decide, which is what used to happen: the verdict was **discarded**. A part an adapter could not carry was skipped and the request **succeeded**, so the model never saw the user's attachment and nothing recorded it. And some verdicts were never reached — Anthropic has no `audio` or `video` arm, so those parts fall off the end of its `switch` with no `null` to observe. Moving the fact onto the target makes it data: enforced in one place, and checkable (`runMediaDeclarationCheck` asserts each adapter's declaration against its real wire projection).

**A declined part is reported.** One `ctx.log` warning per decline, carrying coordinates that join to a timeline entry id.

> [!IMPORTANT]
> A `reference` is the one source the framework **cannot** resolve — `fileId` is in your namespace. Swap it for a `url` or `base64` source in an `onBeforeModelGenerate` hook (that seam runs _before_ the screen, precisely so it gets its chance), or accept that it is dropped and reported.

### Cache boundaries — what the target can honour

`applyCacheSupport(messages, target)` is the pure screen behind the executor's cache step. It reads every `CacheBoundary` a message or part carries against `target.capabilities.cache`: a target without `explicit` support declines them all — it caches on its own terms, so a marker has nothing to become — and a target with it declines a longer lifetime placed after a shorter one and keeps only the last `maxBoundaries`. The result is the messages with the declined boundaries stripped, plus a `declined` list naming each by message and part index with its reason. Nothing throws: a lost boundary costs cache efficiency, never the request. When nothing is declared the messages come back by identity.

### Attribution — repair is yours, legibility is ours

A provider rejects a **request** and names nothing inside it. Since every turn replays the whole conversation, one bad entry then breaks every future turn.

The framework does not repair that, and cannot: repair needs to know what in your store is durable versus derived, whether you may mutate it, and what a quarantine means in your data model. So it owes you the facts it uniquely holds, and you decide.

| We own               | You get                                                    |
| -------------------- | ---------------------------------------------------------- |
| The projection       | `buildMessageProvenance` — which entry produced which part |
| The adapter boundary | `applyMediaSupport` declines, and `detectDroppedInputs`    |
| The error taxonomy   | `ProviderRejected`, status, `isTransientProviderError`     |
| The wire             | The request as sent, at a hook                             |

```ts
const messages = buildMessages(tree);
const provenance = buildMessageProvenance(tree);
provenance[1]?.[1]; // → { entryId: "m_7", blockIndex: 1 } — durable, unlike a position
```

Provenance is **derived, never stored**: it is a function of `(tree, target)`, so it is a property of a _projection_, not of a message — storing it on the entity is the category error of storing a query plan on the table. Same rule as a compiler's source map.

> [!WARNING]
> **It describes THIS projection.** It mirrors the walk `buildMessages` does, so if an adapter supplies its own `project` (Anthropic does) or your app filters via `<Timeline>`, these origins name the wrong entries. The framework's real contribution is the contract — _if you project, emit origins_.

Two facts make the rest cheap and are worth knowing before you build on it. `boundary.target` records which target ran a turn, so a `succeeded` boundary proves every entry it carried was projectable **for that target** — narrowing suspects after a failure to the entries appended since the last comparable success, usually one. And `detectDroppedInputs` catches what a declaration cannot: it re-projects without one input and deep-compares, so an identical request means that input contributed nothing. `n + 1` local projections, no network — a failure-time audit rather than a per-tick cost.

### Tool-call narration (`_summary`)

`buildTools(tools, narrate)` injects a reserved optional `_summary` string property into each model-facing tool schema so the model can narrate what a call is doing in one first-person sentence — the text that lights a tool-start spinner in a UI. It is never added to `required`, never mutates the source schema, and [@agentick/tool-executor](../tool-executor) strips it before validation, so it never reaches a handler or a `tool_result`.

Narration is off by default: it costs one extra schema property per tool plus one extra model-emitted sentence per call. The app's `narrate` flag and each tool's `annotations.narrate` decide:

| App `narrate` | Tool `annotations.narrate` | Injected |
| ------------- | -------------------------- | -------- |
| unset         | unset or `false`           | no       |
| unset         | `true`                     | yes      |
| `true`        | unset or `true`            | yes      |
| `true`        | `false`                    | no       |
| `false`       | anything                   | no       |

A schema that already declares `_summary` is never touched.

### Provider-executed tools

`buildProviderTools` projects declarations for tools the **provider** runs (OpenAI `web_search`, Anthropic server tools, Google grounding) onto `LanguageModelInput.providerTools` — a sibling of the function `tools` list, never a member of it. The projection is deliberately minimal: resolve `name ?? type`, copy `provider` / `type` / `config` verbatim, dedupe by provider plus resolved name (last wins), and return `undefined` when empty so the slot is dropped entirely.

Provider tools carry no input schema (the provider owns the arguments), are never narrated, and bypass tool execution completely.

### The provider-knob channels

Four escape tiers share one set of augmentable provider namespaces. Spec ships them as empty interfaces; each adapter package augments its own slot with the SDK's real types, so `providerOptions.openai` is the shape you'd write against the SDK directly.

| Channel                 | Lives on                                        | Scope                                |
| ----------------------- | ----------------------------------------------- | ------------------------------------ |
| `ProviderClientOptions` | adapter construction                            | SDK client (apiKey, baseURL, region) |
| `ProviderOptions`       | target · rendered tree · message · message part | per-call request shape               |
| `ProviderToolOptions`   | `ToolDeclaration.providerOptions`               | per tool definition                  |
| `providerMetadata`      | content blocks and output parts                 | what the provider **returned**       |

The direction split is the rule worth memorizing: **`providerOptions` is what you send; `providerMetadata` is what came back.** A canonical content block carries only `providerMetadata`, and projection maps it onto the _input_ part's `providerOptions` — which is how model-produced opaque data (a Gemini `thoughtSignature`, a signed reasoning block) replays verbatim on the next turn.

Bags fold through one function — never hand-roll it:

```ts
import { mergeProviderOptions } from "@agentick/spec";

// what an adapter does in prepareRequest: tree/per-render wins over target
const merged = mergeProviderOptions(target.providerOptions, input.providerOptions);
```

`patch` wins per provider-namespace key with a one-level-deep merge, so two adopters decorating the same block under different namespaces never collide.

Canonical generation knobs stay out of that channel entirely. `buildParameters` lifts `temperature`, `maxOutputTokens`, `topP`, `frequencyPenalty`, `presencePenalty`, `stopSequences`, `responseFormat` and `toolChoice` off the tree config into `parameters`, and each adapter translates them into its own dialect (`tool_choice`, `functionCallingConfig`, …), dropping the ones its provider lacks. Provider overrides spread last, so an explicit escape-hatch value always wins over the canonical mapping.

## Model registry — window, pricing, cost

One flat table keyed **`"<serving-provider>/<model-id-prefix>"`** → `ModelInfo`, carrying pricing, context window, output cap, capabilities and an optional tokenizer. `SEED_MODELS` ships approximate defaults; layer your own numbers over them.

```ts
import {
  SEED_MODELS,
  contextUtilization,
  effectiveModelInfo,
  estimateTokens,
  mergeRegistry,
} from "@agentick/model";
import { openai } from "@agentick/model-openai";

const registry = mergeRegistry(SEED_MODELS, {
  "openai/gpt-4o": { contextWindow: 128_000, pricing: { inputPerMTok: 2.5, outputPerMTok: 10 } },
});

const adapter = openai("gpt-4o");
const info = effectiveModelInfo(adapter.target, registry);
contextUtilization(96_000, info); // 0.75 — or undefined when no window is known
estimateTokens("some prompt text", info); // info.tokenEstimator ?? char/4
```

### Estimating a request

`estimateTokenBreakdown` measures a **projected** `LanguageModelInput` — the last shape before the wire, after system text has been folded in, tools attached, and sections formatted. Measuring anything earlier measures a different request.

```ts
import { estimateTokenBreakdown } from "@agentick/model";

const { messages, tools, total } = estimateTokenBreakdown(projected, { info });
```

The split is the point. `total` answers "will this fit in the window". `messages` answers "should I compact" — because folding a conversation cannot shrink a tool schema, and a threshold that counts both can be crossed by something compaction has no power to relieve. Providers report one number for the whole request, so this breakdown has to be computed locally.

Text is `chars / 4`. Media is priced per modality, and the rates come from **the adapter**, declared on the target it derives — right beside `pricing`, for the same reason:

```ts
// inside an adapter
const target: ExecutionTarget = {
  provider: "acme",
  mediaTokens: { image: 765, document: 1_500, audio: 1_500, video: 15_000 },
};
```

Only the adapter can know this. The same 1024² screenshot is ~765 tokens on OpenAI (85 base + 170 per 512² tile), ~1365 on Anthropic (`width × height / 750`), and ~1032 on Gemini (258 per 768² tile) — one shared constant is wrong for everyone by construction. A table inside this package would also be closed to any adapter shipped outside this repo, which is the decisive argument.

Rates are **data**, so they layer like pricing — adopter registry > target > seed — and a deployment overrides without touching adapter code:

```ts
mergeRegistry(SEED_MODELS, {
  "google/gemini-3.6-flash": { mediaTokens: { image: 258 } },
});
```

A target that declares none falls back to `DEFAULT_MEDIA_TOKENS`, which exists so undescribed media costs _something_ rather than nothing. `runMediaDeclarationCheck` (in `@agentick/model/conformance`) enforces the pairing: an adapter that declares which media reach the wire must also declare what they cost.

`info.tokenEstimator` remains the escape hatch for an adapter that wants a real tokenizer (tiktoken and friends) rather than better constants; it may return a bare number or the full `TokenEstimate`.

Executors stamp the estimate on `ExecutionResult.estimate`, which reaches a JSX tree as `useContextInfo().estimated`.

Resolution is longest-prefix over the whole composed key (`openai/gpt-4o-mini` beats `openai/gpt-4o` for minis, and one vendor's prefixes can never reach another's), and `effectiveModelInfo` folds per field with a fixed precedence: **adopter registry > the adapter's self-description > seed**. When no layer knows the model the answer is `undefined` — never a fabricated number.

### The provider segment means the SERVING provider

Not the wire dialect, and not the adapter. The same underlying model re-served through Bedrock, Vertex, OpenRouter or Azure is different data: different markup, different model-id strings, sometimes a different window. And one adapter (`model-ai-sdk`) serves several providers, so keying by adapter would collapse rate cards that have to stay apart. Keying on the serving provider gives each its own row, and they never collide:

```ts
import { mergeRegistry, resolveModelInfo, SEED_MODELS } from "@agentick/model";

const registry = mergeRegistry(SEED_MODELS, {
  "bedrock/anthropic.claude-sonnet-4": {
    contextWindow: 200_000,
    pricing: { inputPerMTok: 3.3, outputPerMTok: 16.5 },
  },
  // Three segments — OpenRouter's model ids contain a slash themselves. The
  // match is on the whole string, so nothing special is needed.
  "openrouter/anthropic/claude-sonnet-4": {
    contextWindow: 200_000,
    pricing: { inputPerMTok: 3.15, outputPerMTok: 15.75 },
  },
});

resolveModelInfo({ provider: "bedrock", modelId: "anthropic.claude-sonnet-4-v1:0" }, registry);
resolveModelInfo({ provider: "openrouter", modelId: "anthropic/claude-sonnet-4" }, registry);
```

### Cost

`estimateCost` is a projection of the same table — one source of numbers:

```ts
import { estimateCost, mergeUsageStats } from "@agentick/model";
import type { UsageStats } from "@agentick/spec";

// `ticks` — one UsageStats sample per model call
const total = ticks.reduce<UsageStats>(mergeUsageStats, {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
});

const cost = estimateCost(total, adapter.target);
cost?.totalUSD; // undefined for a model no layer prices — never a fabricated zero
cost?.pricing; // the row that produced the estimate, for auditing
```

Cached reads and cache writes are billed at their own rates and are treated as **subsets** of `inputTokens`, so fresh input is `inputTokens - cached - written`. Unpriced cache rates fall back to the input rate rather than to zero.

## Streaming extras

**Tag routing.** Some OpenAI-compatible servers (vLLM, LM Studio, quantized local models) emit chain-of-thought as inline `<think>` tags in the content channel instead of a reasoning field. `thinkTagTransform()` re-routes those to `reasoning-*` deltas. `customBlockTransform(defs)` does the same for adopter-declared tags, emitting `custom-block-*` deltas — a way to carve structured channels (citations, sentinels, semantic markers) out of a text stream. Both are built on `StreamTagParser`, which buffers correctly across chunk boundaries, parses attributes, handles self-closing tags, and flushes an unclosed tag as a best-effort block rather than losing it.

**Source interning.** A provider response cites the same URL across many spans. `createSourceInterner()` mints one `Source` with one turn-stable id per natural key (`url`, else `doc:<documentIndex>`), so citations resolve by `sourceId` and the message-level roll-up dedupes cleanly:

```ts
import { createSourceInterner } from "@agentick/model";

const sources = createSourceInterner();
const a = sources.intern({ url: "https://example.com/a", title: "A" }); // → id "s0"
const again = sources.intern({ url: "https://example.com/a" }); // → the SAME object
sources.all(); // every interned source, in first-seen order
```

A source with neither a URL nor a document index has no shared identity and is interned distinctly each time.

## API

### `@agentick/model`

| Export                                                                                       | Purpose                                                  |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `generate` / `generateStream`                                                                | Standalone single-shot call over an adapter              |
| `generateObject` / `GenerateObjectError`                                                     | Schema-validated structured output                       |
| `defineLanguageModelAdapter`                                                                 | The blessed adapter constructor                          |
| `isLanguageModelAdapter`                                                                     | Structural guard for adapter-or-executor slots           |
| `defaultFinalizeStream`                                                                      | End-of-stream finalization, composable                   |
| `withRetry` / `withFallback` / `tapModel`                                                    | Resilience, failover, observability                      |
| `isTransientProviderError`                                                                   | The default retry predicate (429/5xx/network)            |
| `defaultMapProviderError` / `defaultIsAbortError`                                            | The classification table an adapter delegates to         |
| `StreamAccumulator`                                                                          | The canonical delta fold                                 |
| `composeTransforms` / `identityTransform`                                                    | `DeltaTransform` pipeline                                |
| `thinkTagTransform` / `customBlockTransform`                                                 | Tag routing as transforms                                |
| `StreamTagParser`                                                                            | The streaming XML-ish tag parser beneath them            |
| `defaultProject` + `buildTools` / `buildProviderTools` / `buildMessages` / `buildParameters` | Canonical projection and its parts                       |
| `messagePartFromBlock`                                                                       | Projection leaf: one content block → one part            |
| `canonicalRole` / `lowerSemanticRole` / `UnknownMessageRoleError`                            | The role seam — narrow at the fold, lower at the adapter |
| `buildMessageProvenance`                                                                     | Where-provenance over a projected request                |
| `applyMediaSupport`                                                                          | Screen media against the target's declaration            |
| `applyCacheSupport`                                                                          | Screen cache boundaries against the target's record      |
| `detectDroppedInputs`                                                                        | What the adapter silently discarded                      |
| `createSourceInterner`                                                                       | Per-turn one-source-one-id registry                      |
| `SEED_MODELS` / `resolveModelInfo` / `mergeRegistry` / `effectiveModelInfo`                  | The model registry                                       |
| `contextUtilization` / `estimateTokens`                                                      | Window ratio and token estimation                        |
| `SEED_PRICING` / `resolvePricing` / `mergePricing` / `estimateCost` / `mergeUsageStats`      | Cost accounting                                          |

Types: `LanguageModelAdapter`, `LanguageModelAdapterDefinition`, `StreamAccumulatorView`, `AccumToolCall`, `DeltaTransform`, `CustomBlockDefinition`, `StreamTagHandler` / `StreamTagParserConfig` / `StreamTagEvent`, `GenerateOptions`, `GenerateObjectOptions` / `GenerateObjectResult`, `RetryOptions`, `ModelTap`, `SourceInterner`, `ModelInfo` / `ModelPricing` / `ModelRegistry`, `PricingTable` / `CostEstimate`, `MessageProvenance` / `PartOrigin`, `MediaSupportResult` / `PartDeclined`, `CacheSupportResult` / `BoundaryDeclined`, `DroppedInputs` / `DroppedPart` / `ProjectingAdapter`.

### `@agentick/model/testing`

A string answers every call. An array is a script, one step per model call:

```ts
import { scriptedAdapter } from "@agentick/model/testing";

const model = scriptedAdapter([
  { toolCalls: [{ name: "book_trip", input: { city: "Lisbon" } }] },
  "Your Lisbon trip is booked.",
]);
const result = await (await session.send({ messages })).result;

result.toolResults[0].content; // [{ type: "text", text: "Booked Lisbon." }]
model.requests()[1].messages; // …the tool_result the loop fed back
```

| Step                                            | The model call                                                        |
| ----------------------------------------------- | --------------------------------------------------------------------- |
| `"text"`                                        | Replies with the text                                                 |
| `{ text: ["Lis", "bon"] }`                      | Streams one delta per chunk                                           |
| `{ text?, toolCalls: [{ name, input?, id? }] }` | Calls tools (`stopReason: "tool_use"`); ids default `call_<step>_<n>` |
| `{ …, delayMs: 40 }`                            | Pauses before each chunk                                              |
| `{ …, holdOpen: true }`                         | Stays open after its chunks until aborted                             |

A call past the last step throws `ScriptExhaustedError` (`repeatLast: true` answers with the last step instead). `calls()` counts provider starts; `requests()` is every `LanguageModelInput` sent.

| Option               | Effect                                                               |
| -------------------- | -------------------------------------------------------------------- |
| `stream: true`       | `execute()` streams, as `stream: true` does on the provider adapters |
| `failures`, `cause`  | The first N starts throw (default a 429); consume no step            |
| `provider`, `target` | Identity and capabilities                                            |
| `tagOutput`          | Prefixes the text with `${provider}:` (failover tests)               |
| `thinkTags`          | Wires `thinkTagTransform()`                                          |

Spread-override any hook for a behavior-specific variant: `{ ...scriptedAdapter("x"), openStream: () => { throw boom; } }`.

`scriptedDecisions` is the decision-model double. The script answers by question name; an entry may be a function of the state, typed as the state you expect:

```ts
import { scriptedDecisions } from "@agentick/model/testing";

const decisions = scriptedDecisions({
  fraud: (refund: { amount: number }) => ({ probability: refund.amount > 1000 ? 0.94 : 0.02 }),
  team: { choice: "billing" },
  urgency: { score: 2, probabilities: [0.1, 0.2, 0.7] },
});
const app = await createApp(Agent, { model, decisions });

decisions.requests()[0].state; // what the handler asked about
```

Omitted `probabilities` put all the mass on the answer; omitted `confidence` is the answer's probability. A question the script does not name throws `UnscriptedQuestionError`; a `choice` outside the question's labels, or an answer of the wrong type, throws a `TypeError`. `scriptedDecisions<typeof questions>({ … })` types the script against a questions object.

### `@agentick/model/conformance`

Imports vitest; run it from an adapter package's own spec.

| Export                              | Purpose                                                                                  |
| ----------------------------------- | ---------------------------------------------------------------------------------------- |
| `runMediaDeclarationCheck(adapter)` | Asserts `capabilities.media` matches the adapter's real wire projection, both directions |

## Patterns

**Provider packages.** Each implements the adapter contract and augments its own provider namespaces. None depend on the executor or on Effect at runtime — every one of them works standalone through `generate()`.

| Package                                         | Factory                       |
| ----------------------------------------------- | ----------------------------- |
| [@agentick/model-openai](../model-openai)       | `openai(model?, options?)`    |
| [@agentick/model-anthropic](../model-anthropic) | `anthropic(model?, options?)` |
| [@agentick/model-google](../model-google)       | `google(model?, options?)`    |
| [@agentick/model-ai-sdk](../model-ai-sdk)       | `aisdk(model, options?)`      |

**Running inside an app.** [@agentick/model-executor](../model-executor) wraps an adapter with orchestration, backpressure, abort, the request-interception command path, and bus-level delta envelopes. Hand an adapter to `createApp({ model })` and that wrapping happens for you; executor events then flow through the app's event stream.

**Shapes.** [@agentick/spec](../spec) owns `LanguageModelInput`, `LanguageModelMessage(Part)`, `LanguageModelTool`, `AdapterDelta`, `LanguageModelExecutionResult`, `ExecutionTarget`, `MediaSource`, the provider-namespace interfaces, and `mergeProviderOptions`.

**Downstream of narration.** [@agentick/tool-executor](../tool-executor) strips `_summary` before validation and surfaces it alongside the author's `title` / `summary` and the raw tool name as four distinct fields on the tool lifecycle events — the client composes them; no precedence is assumed.

## Roadmap & known gaps

- **No adapter-level conformance suite.** There is no `runModelAdapterConformance`. Adapters are certified today by running the executor's conformance suite against the real executor plus the adapter plus a stubbed provider client — which means certification requires the executor even though the contract itself is Effect-free.
- **Modalities beyond text.** `embed`, `embedMany`, `transcribe`, `generateSpeech` and `generateImage` are not part of the contract; adapters expose them, if at all, outside it.
- **`responseFormat` coverage.** Native on OpenAI and Google only; Anthropic and the AI SDK adapter drop the canonical knob.
- **Chain-wide transforms under `withFallback`.** `adapterTransforms` are compiled before the serving adapter is known, so the primary's transforms apply to whichever adapter ends up serving. Compose adapters that share a projection.
- **Seed registry breadth.** `SEED_MODELS` covers a handful of headline models with approximate numbers. Treat it as a convenience default and override anything cost- or limit-sensitive.
- **No token-budget enforcement.** `estimateCost` and `estimateTokens` report; nothing in this layer stops a call for exceeding a budget.
- **No search ships.** When the declaration and `detectDroppedInputs` both come up empty, narrowing further means probing — re-projecting without a subset and asking again. That is a minimizing search over a candidate set (Zeller's `ddmin`), it needs nothing only the framework has, and it is yours to write. Narrow with the regression range first (`boundary.target` plus your own log) and you will usually not need one.
- **Four adapters still discard inputs silently.** `detectDroppedInputs` makes them _observable_; nothing yet makes them _reported_. The verdicts are not on the stream and not at a hook, so an application only learns of them by asking. Surfacing them per-request is the remaining half of the disclosure invariant. `TODO(decline-reporting)`.
- **Lossy-but-accepted transformations are undetected.** An adapter that keeps an input while changing its meaning — flattening a reasoning block into visible text, joining cache-hinted sections and losing the breakpoints — passes both mechanisms here: nothing was dropped, and the provider accepts it. Only the adapter knows, so only the adapter can disclose it, and no adapter does yet.
- **`customBlockTransform` has no suite here.** It is exercised through the provider packages' executor tests; `StreamTagParser` beneath it is pinned directly.

## Verified by

- `src/__tests__/generate.spec.ts` — the `prepareRequest → send → normalize` round trip, `postProcessForNormalize`, the streaming delta vocabulary, the adapter transform pipeline (think tags → reasoning), and result rejection when the provider stream throws.
- `src/__tests__/generate-object.spec.ts` — `responseFormat` wiring, a raw `jsonSchema()` carried through, the typed validated object, and `GenerateObjectError` on both non-JSON output and schema violation.
- `src/__tests__/combinators.spec.ts` — retry of transient failures and of the stream open, non-retry of non-transient causes, failover to a secondary with the serving adapter's `normalize`, streaming failover through the secondary's `mapChunk`, never-on-abort, exhausted chains, composition of retry with failover, tap transparency with swallowed tap errors, and the transient classifier.
- `src/__tests__/canonical-projection.spec.ts` — wire-native modality parts, the `generated_image` data-URI regression, resource projection, `providerMetadata → providerOptions` on parts and on messages, the tree-over-target `providerOptions` fold, `buildParameters` lifting the generation knobs and `toolChoice`, and `buildProviderTools` name resolution, dedupe, empty-slot omission, and exclusion from the function tools list.
- `src/__tests__/dropped-inputs.spec.ts` — a dropped part found among carried ones and reported nothing for a faithful adapter; a SOLO dropped part whose removal also empties its message (and again when the adapter drops the emptied message wholesale — the apparent confound that is not one); drops across several messages; two identical parts not mistaken for one drop; a dropped `responseFormat` and a dropped tool; **the case it cannot see** — an input carried in a form the provider would reject — pinned so silence is never read as safety; and a drop joined through provenance to the durable entry id.
- `src/__tests__/media-support.spec.ts` — undeclared targets unscreened (by reference); a declared kind carried and an undeclared one declined; an entire omitted modality declined, and `[]` read the same as omission; a declined image not taking neighbouring text with it; a message emptied by the removal dropped while an already-empty one is left alone; and declines joining provenance to name a durable entry id, over a tree where the filtered list diverges from the indexed one.
- `src/__tests__/cache-support.spec.ts` — messages returned by identity when nothing is declared, whatever the target; every boundary declined and stripped from the wire on a target that caches on its own terms; a well-formed set (longer lifetimes first, within the limit) untouched; a longer lifetime after a shorter one declined; and the boundaries nearest the end kept when more are declared than the target takes.
- `src/__tests__/provenance.spec.ts` — the alignment invariant (`provenance[i][j]` describes `messages[i].content[j]`) over the trees a divergent walk would go off by one on: cache-hinted section blocks keeping one part each, several system entries merging into one message, a system entry contributing no parts, no system entry at all, a free-floating grounding message, mixed blocks, empty content; plus the timeline message id rather than a position, the section's stable id for a system part, two adjacent sections each attributable once a boundary makes them two parts, a joined part named by the block it starts at, `entryId` omitted rather than invented when there is none, and out-of-range lookups returning `undefined`.
- `src/__tests__/narration-injection.spec.ts` — `_summary` off by default, injected when the app narrates or a tool opts in, added to `required`, skipped on `annotations.narrate: false`, on app `narrate: false` over a tool opt-in, and on an author-owned `_summary`; source schema never mutated; dispatch-only tools dropped.
- `src/__tests__/cache-hints.spec.ts` — message-level cache boundaries carried, a block-level boundary reaching the part it rides, and a message-level one marking the last part it covers. Plus the adjacent-text join: two sections producing the exact bytes the formatter's merge produced before it moved here, the refusal across a cache boundary and across per-part provider knobs in either direction, a media part breaking the run, and a message with nothing to join coming back untouched.
- `src/__tests__/semantic-roles.spec.ts` — the fold keeping `grounding` / `event` intact, an unknown role throwing rather than being cast, the three adapter tables including `grounding` → `developer` on OpenAI, a partial table throwing rather than emitting `undefined`, leading system entries merging in order, every other entry keeping its index, and no system message at all when the tree has no system entry.
- `src/__tests__/model-info.spec.ts` — longest-prefix resolution, `mergeRegistry` layering, the adopter > self > seed precedence in every direction, `undefined` when no layer knows the model, utilization ratio and clamping, token estimation, single-source pricing parity, and distinct rows per serving provider for the same underlying model.
- `src/__tests__/pricing.spec.ts` — longest-prefix pricing, fresh/cached/write rate splitting, rate fallbacks, table layering, `mergeUsageStats` optional-field handling, and the explicit-table > `target.pricing` > seed order.
- `src/__tests__/message-sources-rollup.spec.ts` — `defaultFinalizeStream` deduping a source cited in two blocks and unioning distinct sources across blocks.
- `src/__tests__/source-interner.spec.ts` — turn-stable ids in first-seen order, dedupe by URL and by document index, distinct interning with no natural key.
- `src/__tests__/stream-tag-parser.spec.ts` — passthrough, attribute parsing, self-closing tags, tags split across chunks, handler callbacks, multiple registered tags, and flush of incomplete or unclosed tags.
- `src/__tests__/scripted-decisions.spec.ts` — `scriptedDecisions`: each question type answered from the script with the distribution filled around the answer, a scripted distribution kept, a state-computed answer, `requests()`, `UnscriptedQuestionError`, and wrong-type / unknown-label rejection.
- Custom blocks and per-provider `responseFormat` translation are covered in the provider packages' executor suites; the request-interception path in [@agentick/model-executor](../model-executor).
