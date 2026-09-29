# @agentick/model-typesafe

**System One as a decision model.** `typesafe.decisions()` returns a `DecisionModelAdapter` (ADR 112): a state and a map of typed questions go in, typed answers with probability distributions and a confidence come out. No messages, no tools, no generated text — which is why it is its own executor family and not a language model. The same value drives `ctx.decisions` inside an app and answers a three-line call with no framework in sight.

## Install

```bash
npm install @agentick/model-typesafe
```

`@agentick/model` and `@agentick/spec` arrive with it. The SDK's API key is `TYPESAFE_API_KEY`, or `apiKey` in the options.

## Quick start

```ts
import { decisions } from "@agentick/spec";
import { typesafe } from "@agentick/model-typesafe";

const model = typesafe.decisions("jev-latest");

const { answers } = await model.decide({
  state: "Hi, I was charged twice for March and need it fixed before payroll.",
  questions: {
    spam: decisions.noul("Is this unsolicited?"),
    team: decisions.choice("Which team handles this?", {
      billing: "charges and refunds",
      support: null,
    }),
    urgency: decisions.score("How urgent?", ["can wait", "this week", "today"]),
  },
});

answers.team.choice; // "billing" | "support" — typed from the question
answers.team.confidence; // how concentrated the distribution is
answers.spam.probability; // P(yes)
```

Answers are keyed and typed by the questions object: a `choice` answer's `choice` is one of its labels and its `probabilities` has one entry per label; a `score` answer carries the level, a legend and the distribution. The constructors are the SDK's own argument order, so a call site reads the same with either import.

Inside an app the adapter is a slot. Tool handlers and tree handlers (`guardToolDispatch`, transforms, observers) reach it as `ctx.decisions`; app-level `hooks` / `guards` / `use` do not:

```tsx
const app = await createApp(<Agent />, {
  model: google("gemini-2.5-flash"),
  decisions: typesafe.decisions(),
});

// in a tool handler or a tree guard
const { answers } = await ctx.decisions.decide({ state, questions });
```

Every call is the `model:decide` command on the app's substrate — journaled, spanned, vetoable through the guard bag as `modelDecide`, and costed when a card is declared.

## Options

| Option          | Meaning                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------- |
| `apiKey`        | Else `TYPESAFE_API_KEY`                                                                         |
| `baseURL`       | Else the SDK's default                                                                          |
| `clientOptions` | The SDK's whole config — retry policy, timeout, logger, `fetch`. `apiKey` / `baseURL` above win |
| `client`        | An injected `{ systemOne }` — the test seam                                                     |
| `rates`         | Your rate card. The framework ships none                                                        |

The card as published (September 2026), input only, output free:

```ts
typesafe.decisions("jev-latest", {
  rates: { id: "typesafe:jev@2026-09-18", currency: "USD", perMTok: { input: 42_000, output: 0 } },
});
```

Without a card a call is _unpriced_, recorded as unpriced — never as zero.

## The wire

`POST /v1/systemone` with `{ model, state, questions }`. The mapping is near-identity: the wire names a yes/no answer `noul`, the family names it `probability`; choice and score answers pass through; `usage` comes from `input_tokens` / `output_tokens`; the response's `model` is the resolved versioned id (an alias like `jev-latest` resolves server-side) and rides `finishMetadata.model`. The target declares `capabilities.contextWindow: 64_000`, the published total.

**Errors.** `APIUserAbortError` → `ProviderAborted`, `APITimeoutError` → `ProviderTimeout`, `APIError` → `ProviderRejected` with its status (401, 422, 429, 529 are the documented ones), anything else through the default table. The SDK retries on its own with exponential backoff and honours `Retry-After`; tune it through `clientOptions.retry`. `withRetry` from `@agentick/model` composes on top when that is not enough.

**Not modeled.** Streaming and batching — the API has neither. `models.list()` — the catalog is one model with two aliases.

## Where it belongs

Code calls it; the model does not. A decision model asked by a language model is the one use its own documentation argues against. The callers are hooks, routers and classifiers: confidence routing before an irreversible action, re-ranking, guardrails on tool results, intent routing before a turn.

## Verified by

- `src/__tests__/typesafe-decisions.spec.ts` — the request as the wire shape over an injected client; a noul answer named as a probability, choice and score passing through, the legend typed from the levels; usage folded and the resolved model on `finishMetadata`; the target's family, provider, window and card; the abort signal as the SDK's request option; and the error map onto the execute channel.
