# ADR 113 — Context size is measured on the rendered IR, fed back, and converged monotonically

**Status:** DRAFT 2026-09-18 (Fable, for Ryan — direction set in design conversation).
**Builds on:** ADR 89 (the model call is a command), the token estimator over the projection
(`@agentick/model/token-estimate`), `RenderContext.contextInfo`, `buildMessageProvenance`.
**Constraint stated by Ryan:** the estimated context size in tokens MUST be computed from the
rendered and formatted IR. v1 did this and re-rendered until the estimate stabilised, for better
or worse. This ADR keeps the "from the rendered IR" and fixes the "for better or worse".

## TL;DR

1. **Measure the projection, once per pass.** The loop already renders, projects and, after the
   call, estimates the projected `LanguageModelInput`. Move the estimate before the call and
   attribute it per entry through provenance: `ContextSize { total, system, tools, entries:
Map<entryId, tokens> }`. Nothing is estimated from stored blocks any more; the `<Timeline>`
   budget's `getEntryTokens` over entry content becomes the first-pass fallback only.
2. **Feed it back through the seam that exists.** `RenderContext.contextInfo` gains
   `estimate?: ContextSize`; `useContextInfo()` returns it synchronously (it already has the
   `estimated` slot, filled a tick late today) and the `<Timeline>` budget sizes entries from it.
3. **Converge by construction, not by hope.** A second pass runs only when something in the
   tree declared it depends on size and the measurement differs from what the pass rendered
   with. The stop condition is exact — the projection's bytes are identical to the previous
   pass — and the built-in budget is monotone within a tick (it may drop more, never re-admit),
   so the sequence is finite. Cap at three passes with a diagnostic; v1 had neither the
   monotone rule nor the exact stop, which is where "for better or worse" came from.
4. **Warm start across ticks.** The prefix is append-only inside a turn, so pass 1 of the next
   tick renders with the last measurement. Most ticks render once.
5. **Accuracy without a tokenizer.** `chars / 4` is coarse and provider-dependent. After every
   tick the loop knows actual `usage.inputTokens` against its own estimate; an EWMA ratio per
   session and model calibrates the next estimate to within a few percent. `ModelInfo.tokenEstimator`
   stays the exact path for a deployment that mounts a tokenizer.

## Context — what is measured where today

| Consumer                                         | Measures                                   | Layer                           | Problem                                                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<Timeline maxTokens>` budget (`compactEntries`) | `getEntryTokens(entry)` over stored blocks | pre-render                      | ignores the compact view, the formatter dialect, `<Formatted>` islands, and anything the render prop adds; over-counts collapsed entries and evicts early |
| `useContextInfo().estimated`                     | `executor.estimateInput(projected)`        | post-render, **after the call** | a tick late; components size this render on the previous one                                                                                              |
| `shouldCompact` (`CompactDecisionCtx.estimate`)  | the same post-call estimate                | post-render                     | correct layer, same lag                                                                                                                                   |
| `useContextInfo().usedTokens`                    | actual `usage.inputTokens`                 | the wire                        | exact, and a tick late by nature                                                                                                                          |

The estimator itself is already right: `estimateTokenBreakdown` walks the projected parts, the
last shape before the wire, with per-modality media rates from the target. What is wrong is
_when_ it runs and _who_ can see it.

## Decision

### 1. `ContextSize` — the measurement

```ts
interface ContextSize extends TokenEstimate {
  // { messages, tools, total }
  readonly system: number;
  /** Rendered tokens per timeline entry, from provenance. Absent for parts with no entry. */
  readonly entries: ReadonlyMap<string, number>;
  /** actual / estimated over recent ticks; 1 until the first tick answers. */
  readonly calibration: number;
}
```

Produced by `measureContext(projected, provenance, info, calibration)` in `@agentick/model`:
one pass over the projection's parts, summing `partChars` per origin entry. O(bytes), no
tokenizer, no second fold — provenance is already the parallel structure.

### 2. The feedback slot

`RenderContext.contextInfo.estimate?: ContextSize`. The session's render-context resolver rides
it exactly as `contextWindow` rides today. `useContextInfo()` returns `estimated` from the
render context when present, else the observed tick-end value (unchanged behaviour when the
loop runs a single pass).

`<Timeline>` budget: `getEntryTokens(entry)` becomes
`contextInfo.estimate?.entries.get(entry.message.id) ?? getEntryTokens(entry)`. First pass
falls back; every later pass and every warm-started tick uses rendered sizes.

### 3. The loop: render → project → measure → (render again) → call

In the loop executor's tick, replace "render once" with:

```
size = carried from the previous tick (or undefined)
for pass in 1..3:
  tree = renderTree({ contextInfo: { contextWindow, usedTokens, estimate: size } })
  projected = project(tree)
  next = measureContext(projected, buildMessageProvenance(tree), info, calibration)
  if (!tree.dependsOnSize) break          // nothing read the estimate: one pass, as today
  if (bytesOf(projected) === bytesOf(previousProjected)) break   // exact fixed point
  size = next
diagnostic when the cap is hit
```

`dependsOnSize` is a bit the render sets when `useContextInfo()` (or the budgeted `<Timeline>`)
runs — the same mechanism as the `fetchCount()` signal the Suspense loop uses. A tree that
never asks for its size never pays a second pass.

**Monotonicity, the rule that makes it converge.** Within a tick the built-in budget may only
evict more than the previous pass, never re-admit. With a finite entry set the sequence of
decisions is monotone and terminates; the exact byte comparison detects the fixed point the
pass it is reached. Adopter components that read `useContextInfo()` are asked to follow the same
rule (compress harder as the estimate rises, never loosen mid-tick); the cap and the diagnostic
are the safety net for one that does not.

### 4. Calibration

At tick end the loop has `usage.inputTokens` and the `ContextSize.total` it sent. It keeps
`calibration = ewma(actual / total)` per session and target, seeds the next tick's measurement
with it, and reports it on `ContextSize`. Media rates stay per target; a real tokenizer through
`ModelInfo.tokenEstimator` short-circuits calibration to 1.

### 5. What does not change

- `shouldCompact` keeps reading `estimate.messages` — now the pre-call measurement of the
  projection it is deciding about, not the previous call's.
- The compact view (Ernesto's cold-start collapse) is keyed to the log, not to size, so it
  neither feeds nor is fed by this loop. That is deliberate: size-keyed rendering is what
  oscillates.
- `reflect()` measures nothing; the compaction summary's inputs are ADR-adjacent work (honour
  `gen.entries`).

## Consequences

- Every size-dependent decision — budget eviction, adaptive compression, compaction — sees the
  size of what the model will actually receive, in this tick.
- One render per tick in the common case; two when a size boundary is crossed; never more than
  three, and never an oscillation.
- Estimates within a few percent of billed tokens after the first tick, on every provider,
  without shipping tokenizers.

## Open questions

- Whether `dependsOnSize` should be per-component (re-render only the subtrees that read the
  estimate) — the reconciler can do it, the projection cannot be partially re-derived, so the
  saving is render time only. Defer until a tree shows a cost.
- Per-entry sizes for a `<Formatted>` island that folds several entries into one part: the part
  is attributed to the entry it starts at, as provenance already does. Good enough for a budget;
  wrong for a per-entry accounting UI.
