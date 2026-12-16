---
"@agentick/model-google": minor
"@agentick/spec": minor
"@agentick/model": minor
"@agentick/model-executor": minor
"@agentick/model-typesafe": minor
---

Decisions take media: `DecideInput.media` (`MediaBlock[]`, judged in order after `state`). `DecisionModelExecutor` screens it against `target.capabilities.media` with `mediaDeclineReason` (new in `@agentick/model`, the per-item verdict `applyMediaSupport` already made) and fails the call with `ProviderRejected` rather than dropping an item. `typesafe.decisions()` declares `media: {}`, so a TypeSafe call with media fails before it is sent.

`google.decisions(model = "gemini-decision-2")` — Gemini's Decisions API as a decision-model adapter (ADR 112), beside `google.images()` and `google.embeddings()`. Questions go out in Google's shape (`noul` criteria as `true_description` / `false_description`, a question without instructions is named by its key), answers come back in the family's (`noul` as `probability`, the score legend is the caller's own levels), blocked input and a missing answer are `ProviderRejected`. It serves on the Developer API and on Vertex; Vertex takes the model's bare id, so the adapter drops the `models/` prefix there.

`@google/genai` moves to `^3.9.0` (decisions arrived in 3.2). genai 3 defaults the Developer API to `v1`, which serves no preview models and no decisions, so `buildClientOptions` keeps Developer API clients on `v1beta` unless `GOOGLE_GENAI_API_VERSION` or an explicit `apiVersion` says otherwise. Vertex clients are unchanged.
