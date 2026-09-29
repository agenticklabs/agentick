# The model catalogue from models.dev

Status: for Ryan's decision, 2026-09-29. No code until approved.

## Today

`SEED_MODELS` in `packages/model/src/model-info.ts` is a hand-maintained table of 14 models, marked "APPROXIMATE" in its own comment, migrated from v1, with date-based promo pricing getters (Gemini doubles on 2027-01-01). It projects into `ModelFacts` (`spec/src/data/model-facts.ts`): `pricing` (`inputPerMTok`, `outputPerMTok`, `cachedInputPerMTok`, `cacheWritePerMTok`), `contextWindow`, `maxOutputTokens`, `capabilities`. Consumers: token budgeting and context info (session, compiler-react `use-context-info`), cost estimates (`estimateCost`), the model executors, and `app.modelInfo(provider, modelId)`.

`ModelFacts` already says the right thing: every field optional, absent means unknown, never zero. The data behind it is what's wrong.

## models.dev

- MIT (github.com/anomalyco/models.dev), community-maintained, frequent updates.
- Data: `providers/{id}/provider.toml` + `providers/{id}/models/{model}.toml` (per-provider serving: cost, limits) and `models/{lab}/{model}.toml` (provider-agnostic metadata). Model fields: `name`, `attachment`, `reasoning`, `tool_call`, `structured_output`, `temperature`, `knowledge`, `release_date`, `last_updated`, `open_weights`, `cost.*`, `limit.*`, `modalities.*`. Ids are path style: `openai/gpt-5`.
- Access: `https://models.dev/api.json` (provider → models, with serving data), `models.json`, `catalog.json`; SDK `@opencode-ai/models` (MIT, typed, ships a snapshot for offline use; 0.0.89, 6.4 MB unpacked).
- Covers decision models: `typesafe/jev-latest` is listed (context 64k, structured output, no tools).

## Proposal

1. **`ModelFacts` stays the contract.** models.dev is the default data behind it, mapped once: `cost.input/output/cache_read/cache_write` → `pricing`, `limit.context` → `contextWindow`, `limit.output` → `maxOutputTokens`, `tool_call` / `reasoning` / `structured_output` / `attachment` / `modalities` → `capabilities`.
2. **A build-time snapshot, no runtime network by default.** At publish, generate a trimmed snapshot (only the mapped fields, only providers we have adapters for plus the ones the AI SDK adapter reaches) into `@agentick/model`. Size is the check: the SDK's 6.4 MB is too much to ship as-is; a trimmed JSON should be a small fraction.
3. **Explicit refresh, opt-in.** `models.refresh()` (or a configured source URL) fetches `api.json` for adopters who want live data. A framework never fetches from the internet on its own.
4. **Adopter overrides win**, as today's `registry` parameter does: negotiated pricing, private models, fine-tunes.
5. **Delete `SEED_MODELS`** and its dated getters.
6. **Lookup surface:** `app.models.get(provider, modelId)` (G1 Q7), matching `createApp({ models })`.

## Checks before building

1. **Id mapping.** Our ids are `provider/model` (`anthropic/claude-sonnet-5`); models.dev's provider ids must match our adapter names, or we keep a small alias map. Check every adapter we ship (anthropic, openai, google, ai-sdk, typesafe).
2. **Provider-specific vs lab data.** The same model can have different prices per provider (e.g. a model served by its lab and by a reseller). `ModelFacts` is keyed by provider + model, which matches models.dev's `providers/` layout; use that, not the lab-level `models/`.
3. **Cache pricing semantics.** Map `cache_read`/`cache_write` to our `cachedInputPerMTok`/`cacheWritePerMTok` and confirm units (per million tokens).
4. **Freshness in CI.** A snapshot regeneration step and a test that every adapter's default model resolves to facts.

## Questions for Ryan

1. Snapshot plus opt-in refresh (recommended), or live fetch by default?
2. Trim the snapshot to our providers, or ship all of models.dev's providers?
3. Should `app.models.get` also expose the richer fields (knowledge cutoff, release date, open weights) beyond `ModelFacts`?
