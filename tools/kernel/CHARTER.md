# Kernel experiment — charter

**Status:** OPEN 2026-10-05 · week 1 PASSED 2026-10-05 · week 2a PASSED · week 2b PASSED · week 3 DONE 2026-10-05 — verdict in `VERDICT.md` (yes, two qualifications; all of 2b–3 uncommitted by instruction). **Budget:** three weeks, three kill points. **Owner:** Ryan; built by Fable.

## The question

Do five runtime interfaces — **Owner, Context, Procedure, Outcome, Stream** — plus
`operation()` descriptors and `step()` memoization carry agentick's execution loop in
plain Node 24 (`using`, `AsyncDisposableStack`, `AbortSignal`, `AsyncLocalStorage`,
Web Streams), with no Effect and no second runtime?

If yes, the spec is neutralized against these proven shapes and the framework is
converted package by package, each swap a complete end state. If no, the spec stays
as it is and this folder is a study.

## Thesis

The pain in agentick v2 is the Effect/native split: ~600 lift sites, 105 generator
handlers, 39 Effect-typed protocol signatures, every boundary a crossing. The model
underneath — stores as checkpoints, memoize-and-re-drive, the render rule, one IR,
one door — is right and converges with aidk (procedures, boundaries, ALS context) and
pi-durable (checkpoint per step, lease, idempotent rerun). The kernel is their
intersection plus `using`.

## In scope

- `runtime/` — `Owner`, `Nursery`, `InFlight`, `Context`, `operation()`, `procedure()`,
  `Outcome`. Target ≤ 400 LOC.
- `loop/` — execution and drive, `step()` memoization, render fixpoint with tracked
  reads, asks with linger, early tool dispatch, idempotency from MCP annotations
  (`readOnlyHint`/`idempotentHint`), `ctx.callId`, supersede-on-new-send with synthetic
  tool results. Target ≤ 700 LOC.
- `substrate/` — memory inbox, bus, journal. One inbox per harness; a message is an
  operation invocation.
- `connector/`, `scheduler/` (2b) — connectors are the only door: host code and the scheduler
  are connectors like Slack or the wire; the scheduler is the clock over a `SchedulerStore`
  (memory driver; Postgres/BullMQ/DO alarms admitted by the interface). See `BRIEF-2b.md`.
- `stores/` — memory implementations of the **existing** Store protocols; spec types
  (ContentBlock, Usage, StreamEvent, model adapters) reused unchanged.
- `compiler/` — `agent((ctx) => IR)` over the existing IR; one-shot per tick.
- `__conformance__/` — the loop and session conformance subset, run against this kernel.
- `specs/` — TLA+ models checked locally with TLC: owner tree + InFlight (close
  terminates, nothing outlives its owner); step + lease (an effect runs at most once
  across crash/re-drive, never skipped); one door; render fixpoint termination.
- `page/` — served view like the atlas: nouns, call graph of a run, journal replay,
  spec results.

## Out of scope

React/Solid/Angular compilers (contract only), MCP client/server, gateway and wire,
tasks beyond the record shape and spawn/complete, rooms, Knowify, any change under
`packages/`, any publish. Lean. Effection.

## Decisions imported (not re-opened here)

Stateless loop: an ask ends the drive, the answer starts a new drive of the same
execution. Tick / execution / drive / turn vocabulary. Trees live for a tick; state
lives in stores. Every operation takes one input record; `use`/`guard`/`hook` are one
middleware shape with three types; interceptors compose app-outer. Durability is
step memoization only; no replay engine; the journal is audit, not state.
`outputSchema` required on tools. Tasks are owned by the session or host, never the
execution; durable context is data on the record. Effect appears nowhere in the kernel.

## Oracle

1. The loop + session conformance subset passes unmodified (list fixed in week 1).
2. The TLA+ models check with TLC for small bounds (2 hosts, 3 steps, 2 asks).
3. The incident list replays: Aug-18 teardown leak (no subscription survives its
   owner), lost aborts (every await takes the signal), `input_required` resume (an
   answered ask re-drives), knobs render order (declarations commit after render).

## Kill points

- **Week 1:** `Owner` over `AsyncDisposableStack` cannot express cancel → wait → release
  cleanly, or the owner-tree TLA+ model fails. Stop.
- **Week 2:** memoize-and-re-drive needs a replay engine, or asks with linger cannot be
  made exactly-once under the lease model. Stop.
- **Week 3:** conformance subset not green, or the kernel exceeds 2× its LOC target. Stop
  and write the verdict anyway.

## Rules

No changes under `packages/`; no publish; no Knowify. **Amended 2026-10-06:** additive, Effect-free
changes under `packages/` that let the kernel import agentick directly are allowed; behavior changes
are not. The kernel imports `@agentick/spec`, `@agentick/model` and `@agentick/utils` as workspace
packages; the generated copies are gone. The thesis is carried by `scripts/__tests__/lint.spec.ts`
(no `effect` import, `@agentick` imports only from Effect-free entries, erasable source) and
`scripts/__tests__/plain-node.spec.ts` (a full drive in plain Node loads no module under `/effect/`).
Every claim in `CHARTER.md` and
the walkthrough gets a test or a TLA+ property or is listed under "not shown". Commits
by pathspec, this folder only. Verdict written at the end whatever the outcome.

## Open

`AsyncContext` when it lands (same semantics as ALS; no design change). Pausing
sandboxes for code mode (v1 re-runs scripts with memoized bindings; scripts must be
deterministic w.r.t. binding results). Whether `Harness` is a class or `harness({…})`.

## Week 1 verdict (2026-10-05)

`runtime/` landed at 389 LOC (target 400): Owner, Nursery, InFlight, Context, `operation()`,
`procedure()`, Outcome/Verdict; 50 tests; `Owner.tla` checked by TLC on a chain and on siblings
(106k / 152k states), with two negative controls that violate as required. Owner over
`AsyncDisposableStack` expresses cancel → wait → release cleanly. Not a kill point.

Decisions taken at the gate:

- Children are tracked in a Set and pushed onto the parent's stack only at close (the stack has
  no removal; a session-lived owner must forget closed children). Order: all open children, newest
  first, then resources.
- `Nursery` gets a function form, `nursery(label, async (n) => …)`, as the primary API: only the
  function form can see the block's throw and abort children; the class stays for composition.
- `procedure()` validates **output** as well as input; a bad output is a `failed` record
  (`OutputInvalid`). `outputSchema` is required on tools, so the kernel enforces it.
- The oracle is the **46 claims** of the inbox (9), journal (12), event-bus (6), loop-executor (5)
  and session-harness (14) conformance suites, **ported as kernel-native tests with the same `it`
  names** — the suites themselves are Effect-typed and certify the v2 protocol, which the kernel is
  not. Claims that are v2-API-specific rather than loop-semantic are dropped by name with a reason.
- `tools/kernel` stays self-contained: the few spec data types it needs (ContentBlock subset,
  Usage, ToolAnnotations) are copied with their source named, as `schema.ts` already is. Resolving
  `@agentick/spec` from here would pull Effect's types in transitively; that is the spec-
  neutralization step's job, not this folder's.
- Noted, not fixed: a child's release failure is reported by the child and again by the parent's
  aggregate; Node 24.16 keeps the most recently removed `{ signal }` listener reachable (Owner
  removes explicitly); TLC 1.7.4's default fingerprint set intermittently fails after a complete
  run (`check.sh` selects OffHeapDiskFPSet).

## Week 2a verdict (2026-10-05)

Substrate (inbox/bus/journal), Harness with an app-outer interceptor registry, memory stores,
`createTool` with required `output` and MCP annotations, `agent()` over a tracked-read render
fixpoint, scripted model adapter, and the drive loop landed at ~900 new LOC (cap 900); 125 tests;
38 of the 46 oracle claims ported by name, 8 listed in `__conformance__/NOT-PORTED.md` as
v2-API-specific (checkpoint fan-out, `StateApplicator`, `TickEndForwardDecision`). TLC unchanged.
Spec data types are **verbatim copies generated by `scripts/sync-types.mjs`** (whole files where
import-free; declaration-range extraction otherwise; one named substitution, `ToolHandlerCtx` →
the kernel's `ToolContext`, visible in the script's BINDINGS table) with a drift test in
`pnpm check`. Not a kill point.

Findings:

- **No replay engine.** Re-drive is record lookups plus two rules: an orphaned step (`started`,
  never `done`) is decided by `onOrphan` — a tool re-runs iff `readOnlyHint || idempotentHint`,
  else a synthetic interrupted result; an orphaned model step is rebuilt from the persisted chunks
  and sealed `interrupted`, never re-called (re-calling would orphan early-dispatched effects).
- **One special case, accepted:** a memoized `render` stores only the serializable request; on a
  memo hit the loop renders once more, unmemoized, to rebind tool handlers (code is not data).
- **Early dispatch + verbatim persistence held without special cases**: dispatch once by callId
  from `tool_use_complete` while streaming or from the sealed output on recovery; results held and
  appended in call order after the entry seals or is marked interrupted.
- **Finalizer owner.** An operation that must run during teardown (`Execution.End`) needs its own
  owner: the drive's owner has begun cancelling and correctly refuses new work. Rule for the
  walkthrough.
- Deterministic timeline ids + `put()` upsert make re-appending on re-drive idempotent.
- Smell carried to 2b: `persistAssistant` rewrites the whole entry per chunk — right for the
  memory store, wrong for a real one (chunk appends). `runtime/` is 450 LOC against 400 (gate
  decisions + a schema helper); inside the 2× rule.

## Week 2b verdict (2026-10-05, uncommitted by instruction)

Connectors as the only door (host and scheduler are connectors; one `guard(Session.Receive)`
governs both), `SchedulerStore` + memory driver, `ctx.sleep` as a durable wait, asks with linger
and `Session.Answer`, supersede with provider-shaped synthetic results, leases with a fenced
write and the two-host crash-resume test. 158 tests (33 new: 26 brief claims, 7 extras, plus two
regression tests for bugs found in review). TLC: `Step.cfg` (107k distinct states) and
`StepTwoAsks.cfg` (105k) pass `EffectAtMostOnce`, `NeverSkipped`, `OneWriter`,
`StaleCommitsRejected`, `AnswerAcceptedOnce`, `AnswerDurable`; two negative controls violate
`EffectAtMostOnce` as required. LOC 720 against a 600 cap — inside the 2× rule; `host.ts` carries
the answer/wake handlers, supersede, the door and delivery.

**Finding that corrects the design (TLC-found):** a compare-and-set on the _lease value_ is not
enough for at-most-once. Counterexample: A's lease expires; B reads; A commits `started` and runs
the effect; B's claim still matches the unchanged lease, lands, and writes back a snapshot in which
the step never started; B runs the effect again. The fence is therefore a **record revision**
(`putIf(record, expectedRevision)`); claim and release are fenced writes too. Recorded in
`specs/README.md`.

Decisions taken at the gate:

- Forwarding to the lease holder is not built: `claim` throws `LeaseHeld { holder }` and routing is
  the transport's job.
- A parked drive releases its lease; with a pending ask the status is `input_required`, otherwise
  `running` with no lease and result status `parked`. An answer that clears the last ask flips
  `input_required → running`, so lease expiry can resume if the answering host dies first.
- `abandoned` is a record status (supersede). Synthetic results append after the parked tick's
  sibling results; `Execution.End` runs with `abandoned`.
- Linger defaults in code: elicit 2 s, confirm / client-tool 30 s, 0 when the execution's source
  is not `host`. "Connection lost" is not modelled until a wire exists.
- `Fixpoint.tla` was replaced by a property test over the real `renderFixpoint` (500 seeded sets of
  shrink-only steps converge in ≤ 2 passes; a grow/shrink step hits the cap).
- The sleep deadline is memoized (`sleep:<tick>:<call>:<n>:until`): a handler recomputing
  `Date.now() + ms` on re-run would otherwise re-park forever.

Kill-point watch answered: (a) asks with linger are exactly-once for the _answer commit_ (one
fenced write) and for stepped effects; unstepped code before an ask is at-least-once, the
documented cost; no replay engine. (b) The scheduler fits `defineConnector` unchanged; `inbound`
widened to carry an optional `op` and `principal` — one shape. (c) Supersede needed only `read` +
upsert from the timeline store. (d) The drive cannot be written without the connectors harness:
sleep, linger, deadlines and lease expiry all re-enter through the scheduler's `inbound` (test:
"with connectors stopped, a sleeping execution is never re-driven") — so connectors are kernel.

Smells carried to week 3: per-chunk entry rewrites now bump the record revision per step write;
the inbox answer cache grows per scheduler firing; lease-expiry entries are never cancelled (a
stale wake is a no-op).

## Week 3 verdict (2026-10-05, uncommitted by instruction)

See `VERDICT.md`. Gates: 244 tests / 29 files, `pnpm tla` green with four negative controls.
Judge's notes on the verdict's qualifications and open items:

- **`runtime/` at 768 against 400 (1.92×).** The 400 target was set for week 1's five interfaces;
  the directory now also holds `Scope`, the moved registry, the stream output kind, the outcome
  face and the error conversions. Re-baseline rather than golf; ~60 lines of type plumbing are a
  fair cut. Not a kill point.
- **The Node resolve hook** is an artifact of the experiment's self-containment rule (verbatim
  copies carry `.js` specifiers), not of the design: it disappears when the kernel imports
  `@agentick/spec` directly, and the spec-neutralization PR sets `rewriteRelativeImportExtensions`.
- **The 39 vs 72 count:** both are right. 39 = protocol _method signatures_ returning
  `Effect.Effect<…>` (`\): Effect\.Effect<`); 62–72 = _lines_ carrying an Effect or Stream type;
  28 = files importing `effect`. The PR rewrites the 28 files; the 39 are the signatures callers
  see.
- **Decisions surfaced for Ryan** (added to inventory §7 as U21–U23): the tick as an operation
  (so the journal is an op tree, not only a scope path) — done, uncommitted (`loop:drive` ›
  `loop:tick`); `use` naming two
  relationships — recommend `owner.own(resource)` so `use/guard/hook` keeps Express/Koa canon;
  cancelled-with-partial-result rejects with `OwnerClosed` where v2's ratified ruling
  (2026-07-27) resolves with `stopReason: "aborted"` — recommend carrying v2's ruling.
- Five inventory rows marked "carried" are not in the kernel and not pinned (principal on store
  calls, handle `status`, interceptor removal by identity, duplicate-copy guard, cost per tick):
  all conversion-time items; the inventory statuses are corrected to "3".
