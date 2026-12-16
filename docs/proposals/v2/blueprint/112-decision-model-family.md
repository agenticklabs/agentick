# ADR 112 — The decision-model family: calibrated typed answers as a third executor family

**Status:** ACCEPTED 2026-09-18 (Fable, for Ryan — direction ratified in design conversation).
**Builds on:** ADR 105 (model modalities: one adapter contract + one executor family per
modality), ADR 52 (executors and adapters: the split), ADR 89 (a model call is a command),
ADR 66 (optional harnesses reach `ctx` through `ToolHandlerCtxExtensions`).

## TL;DR

1. **A decision model is a family, not a language-model adapter.** TypeSafe.ai's System One
   takes a `state` and a map of typed questions and returns typed answers with probability
   distributions and a confidence — no messages, no tools, no streaming, no generated text.
   Projecting that through the language-model contract would fake messages into `state`, fake
   a `responseFormat` into questions, and discard the distributions, which are the product.
   `generateObject` is the wrong door for the same reason: it asks a text generator to emit
   JSON; System One emits no text.
2. **Family `decision-model`, verb `decide`, command `model:decide`**, on ADR 105's recipe:
   contract in spec, executor in `@agentick/model-executor`, provider factory
   `typesafe.decisions()` in `@agentick/model-typesafe`, slot `createApp({ decisions })`,
   facet `ctx.decisions`.
3. **The contract carries the typing.** `DecideInput<Q>` / `DecideResult<Q>`: answers are
   keyed and typed by the questions object — a `choice` answer's `choice` is one of its labels,
   its `probabilities` one entry per label. Question constructors `noul` / `choice` / `score`
   ship in spec (`@agentick/spec/decisions`) so the vocabulary is agentick's and a second
   provider can implement the family.
4. **One departure from 105:** `defineDecisionModelAdapter` in `@agentick/model`. Images and
   embeddings have no define helper because their adapters share no framing. Every decision
   provider would repeat the same one — `specVersion`, the answers as one `json` block on
   `output` so the result renders without knowing the family, usage folded with output priced
   free — so the helper takes the wire call and supplies it.
5. **Callers are code, never a model-callable tool.** The model asking a decision model is the
   one use the provider's own docs argue against. Hooks, routers, classifiers and programs
   call `ctx.decisions.decide(...)`.

## Context

System One (docs.typesafe.ai): `POST /v1/systemone` with `{ model, state, questions }`; three
question primitives — `noul` (a probability of yes), `choice` (a label plus the full
distribution and a confidence), `score` (a level plus legend, distribution and confidence);
text-only state, 64k context, input billed at $0.042/MTok (`42_000` micro-units in our cards),
output free; aliases `jev-latest` / `jev-preview` resolve to a versioned id the response
reports. The SDK (`@typesafe-ai/sdk`) retries with backoff and honours `Retry-After`; its
whole value is the `const Q` generic that types answers from questions.

## Decision

### 1. Spec (`spec/data/decisions.ts`, `spec/protocol/executor.ts`, `spec/decisions`)

```ts
type DecisionText = string | readonly DecisionValue[] | { readonly [k: string]: DecisionValue } | null;
interface NoulQuestion   { type: "noul";   instructions?: DecisionText; criteria?: { true?: DecisionText; false?: DecisionText } | null }
interface ChoiceQuestion<L extends ChoiceLabels> { type: "choice"; instructions?: DecisionText; criteria: L }
interface ScoreQuestion<S extends ScoreLevels>   { type: "score";  instructions?: DecisionText; criteria: S }  // ≥ 2 levels, ordered

interface NoulAnswer   { type: "noul";   probability: number }
interface ChoiceAnswer<L> { type: "choice"; choice: keyof L & string; confidence: number; probabilities: { [label in keyof L]: number } }
interface ScoreAnswer<S>  { type: "score";  score: number; confidence: number; legend: {…}; probabilities: {…} }

interface DecideInput<Q extends DecisionQuestions>  { state: DecisionState; questions: Q; providerOptions?: ProviderOptions }
interface DecideResult<Q extends DecisionQuestions> extends ExecutionResult { answers: { [K in keyof Q]: AnswerFor<Q[K]> } }

interface DecisionModelAdapter { provider; target /* kind: "decision-model" */; decide<const Q>(input: DecideInput<Q>, signal?): Promise<DecideResult<Q>>; mapProviderError? }
interface DecisionModelExecutorProtocol { family: "decision-model"; target; ready; decide<const Q>(input, opts?: ModalityCallOptions): Promise<DecideResult<Q>> }
```

`isDecisionModelAdapter` is the structural guard beside the other two: a `decide` function and
no `family`. Constructors: `noul(instructions?, criteria?)`, `choice(instructions, labels)`,
`score(instructions, levels)` — the SDK's own argument order, so a call site reads the same
with either import.

### 2. `@agentick/model` — `defineDecisionModelAdapter`

```ts
defineDecisionModelAdapter({
  provider, target,
  decide: (input, signal) => Promise<{ answers, usage?, model? }>,   // the wire call, nothing else
  mapProviderError?,
}): DecisionModelAdapter
```

Supplies `specVersion`, `output: [json(answers)]`, `usage` as given (output tokens are
counted where the provider reports them; the rate card prices them), and
`finishMetadata.model` from the resolved model id.

### 3. `@agentick/model-executor` — `DecisionModelExecutor`

`ModalityExecutor<DecideInput, DecideResult>` minting `model:decide`; span attributes
`<ns>.decision.model` and `<ns>.decision.questions` (count). Provider errors through the
adapter's `mapProviderError`, else the default table. `ctx.decisions` augmented beside
`ctx.images` / `ctx.embeddings`.

### 4. `@agentick/model-typesafe` — `typesafe.decisions(model = "jev-latest", options?)`

Options: `apiKey` (else `TYPESAFE_API_KEY`), `baseURL`, `clientOptions` (the SDK's config),
`client` (an injected `{ systemOne }` — the test seam), `rates`. Target:
`{ kind: "decision-model", provider: "typesafe", modelId, capabilities: { contextWindow: 64_000 } }`
plus `rates` when given — the framework ships no card; the README states it. Wire mapping is
near-identity: `noul` → `probability`; choice and score answers pass through; usage from
`input_tokens` / `output_tokens`; the response's `model` is the resolved id. Error mapping:
`APIUserAbortError` → `ProviderAborted`, `APITimeoutError` → `ProviderTimeout`, `APIError`
(status) → `ProviderRejected`, else the default table. The SDK's retry stays on;
`withRetry` is opt-in as for every adapter.

### 5. App slot + facet

`createApp({ decisions })` resolves exactly as `images` does: a bare adapter is wrapped in a
`DecisionModelExecutor` on the app's substrate with the interceptor cascade; a pre-built
executor is taken as is. Folded into `ctxExtensions` as `ctx.decisions`. Absent slot, absent
facet.

### 6. Amendment 2026-12-10 — media, and the second provider

Gemini's Decisions API (`gemini-decision-1`) judges images, documents, audio and video beside
text, so `DecideInput` gains `media?: readonly MediaBlock[]`, judged in order after `state`.
It is a field of its own, as ADR 105's `references` is, because an array of content blocks
cannot be told apart from a `DecisionValue[]` state. `DecisionModelExecutor` screens it
against `target.capabilities.media` with the verdict `applyMediaSupport` uses
(`mediaDeclineReason`), but **fails** the call instead of dropping the item: a judgment made
without the evidence the caller sent is wrong, not degraded. TypeSafe declares `media: {}`.

`google.decisions(model = "gemini-decision-1")` in `@agentick/model-google` is the second
provider, on `@google/genai`'s `decisions.create` (3.2+). Google requires `instructions` on
every question, so a question without any is described by its key; its noul `confidence` is
`max(p, 1 − p)` and is not carried. Developer API only until Google puts the model on Vertex.

### 7. Amendment 2026-12-15 — Vertex, and Gemini Decision 2

Google released `gemini-decision-2` on Vertex (Preview; `global`, `us`, `eu`) and the Developer
API on 2026-12-15, and it is the default. The SDK's `decisions.create` reaches Vertex unchanged
(`v1beta1/projects/{p}/locations/{l}/decisions`), but Vertex accepts only the bare model id: a
`models/` or `publishers/google/models/` name is refused as an unexpected format. The adapter
names the model bare on Vertex and `models/…` on the Developer API. Verified with a live call.

## Consequences

- Third family, zero changes to the two shipped ones or to the language-model contract.
- Every decision call is on the op spine: journaled, spanned, guardable (`modelDecide` in the
  guard bag), costed when a card is declared.
- The next decision provider is a wire call and an error map; the framing is shared.

## Not done here

- A program binding (`decisions.decide()` inside `execute_code`) and the adopter's callers —
  those are the adopter's, on the facet.
- A `ProviderOptions.typesafe` slot: the request has no knobs beyond the model today.
