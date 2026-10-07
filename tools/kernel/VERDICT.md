# Kernel experiment — verdict

**Written 2026-10-05, end of week 3. Uncommitted by instruction.** Gates at the time of writing:
`pnpm check` green (typecheck, `sync-types --check`, 244 tests in 29 files); `pnpm tla` green (two
owner models, two step models, four negative controls violating as required).

## The answer

**Yes, with two qualifications.** Six verbs over plain Node 24 carried the execution loop. The
verbs are `Scope.child`, `Owner.use/defer/run`, `Context.derive`, `registry.extend`, `bus.attach`
and `journal.scoped`, with `operation()` descriptors, one `procedure()` and `step()` memoization.
The loop they carry streams, early-dispatches tools, memoizes and re-drives, parks on asks with
linger, sleeps durably, supersedes, and fences writes under leases. There is no Effect, no
second runtime and no replay engine. Confidence: **high** for the loop the tests exercise.
**moderate** that it survives the phase-3 surfaces (tools registry, structured output, tasks,
compilers), which were never built here.

The qualifications:

1. **`runtime/` is 768 lines against a 400 target (1.92×).** That is just under the 2× kill point,
   not comfortably inside it. Week 3 added the most to it: `Scope`, the moved registry, the
   stream output kind, the outcome face, error conversions. Confidence: **high** that the number
   is right. **Moderate** that it is the honest size of the runtime and not bloat. About 60 lines
   are type plumbing (error channels, overloads, `ProcedureOf`) that a reviewer could fairly cut.
2. **Plain Node needs one resolve hook.** The kernel ran from `.ts` source under Node 24's type
   stripping until week 3 adopted v2's error module verbatim. v2's sources import siblings as
   `./x.js` (tsc's NodeNext convention), and Node does not map that to `./x.ts`. The kernel runs a
   full drive under plain Node with `node --import ./scripts/ts-specifiers.mjs` (19 lines,
   tested), and fails without it (tested). Confidence: **high**.

## What the kernel is

| directory            |     lines | note                                                     |
| -------------------- | --------: | -------------------------------------------------------- |
| runtime              |       768 | target 400 — 1.92×                                       |
| loop                 |       814 | target 700 — 1.16×                                       |
| host                 |       522 | host, session, lease                                     |
| substrate            |       244 | inbox, bus tree, journal                                 |
| stores               |       155 | memory stores of the existing protocols                  |
| connector            |       133 |                                                          |
| tools                |       115 |                                                          |
| model                |       104 | the face the drive consumes + scripted adapter           |
| compiler             |        96 |                                                          |
| scheduler            |        95 |                                                          |
| harness              |        69 |                                                          |
| types (hand-written) |        53 |                                                          |
| **kernel total**     | **3,168** | was 2,755 before week 3 (+413)                           |
| tests                |     3,702 | 244 tests                                                |
| generated copies     |     6,774 | `types/spec`, `types/model`, from `sync-types.mjs`       |
| tooling              |     1,238 | page, sync and resolve scripts; uncounted by the charter |

Week 3, per part. These are estimates from per-file accounting, because nothing was committed
between parts.

| part              |      delta | cap          | note                                                               |
| ----------------- | ---------: | ------------ | ------------------------------------------------------------------ |
| 1 Scope and verbs |        +97 | "may reduce" | did not reduce: `Scope` (58) outweighs the constructor savings     |
| 1b streaming      |     ≈ +118 | —            | `observe()` in `procedure`, `Model.Generate`, the bounded `events` |
| 2 errors          |     ≈ +165 | 150          | 1.1× — inside the 2× rule                                          |
| 3 oracle          | ≈ +23 code | tests only   | two fixes for "carried" claims that did not hold; the model face   |

TLC, unchanged in week 3:

| model                    | distinct states | result                                              |
| ------------------------ | --------------: | --------------------------------------------------- |
| `Owner.cfg`              |          19,326 | no error                                            |
| `OwnerSiblings.cfg`      |          27,538 | no error                                            |
| `Step.cfg`               |         107,286 | no error                                            |
| `StepTwoAsks.cfg`        |         105,069 | no error                                            |
| `OwnerSkipsWait.cfg`     |               — | violates `NoReleaseWithLiveWork` (negative control) |
| `OwnerInfiniteGrace.cfg` |               — | violates `CloseCompletes` (negative control)        |
| `StepNoCas.cfg`          |               — | violates `EffectAtMostOnce` (negative control)      |
| `StepLeaseOnlyCas.cfg`   |               — | violates `EffectAtMostOnce` (negative control)      |

The page (`node page/serve.mjs`, port 4748) shows all of this, extracted from the tree at start.
It has three views: Nouns, A run, and Specs.

## The kill-point watch

- **Did `Scope` shrink any harness constructor? Yes, modestly.** `Harness(address, {owner,
registry, inbox})` became `Harness(scope)`. `ConnectorsHarness` lost its `log` parameter. The
  session lost its own context derivation, and `Host` lost the hand-built parent bag. The net code
  grew (+97), because `Scope` is 58 lines. `Scope` is mostly the five fields plus one derivation
  rule. What makes it more than a wrapper is the address path: the bus tree and
  `journal.scoped` both key on it, and channel isolation falls out of it. Confidence: **high**.
- **Did adopting v2's error module force a shape change? Yes, two small ones.** The codec
  reconstructs with `new Cls(fields)`, so every kernel error constructor became a single args
  record. That is consistent with "one input record per operation". And v2's
  `ToolValidationError` takes wire-safe issues (no symbol path segments), which a Standard Schema
  issue is not assignable to; the kernel converts at its one call site. Reusing v2's `HandlerError`,
  `AskTimeout` and `AddressNotFound` dropped the address and op the kernel's own versions carried in
  their messages. Confidence: **high**.
- **Does the real `LanguageModelAdapter` fit `streamModel` without an adapter layer? No.** Its whole
  type closure (63 declarations across `packages/spec` and `packages/model`) extracts verbatim with
  zero Effect. The kernel's chunk type _is_ the real `AdapterDelta`. A type-level test asserts that
  `mapChunk` and `finalizeStream` return exactly the kernel's chunk type. Driving a real adapter
  still needs three things the kernel does not build:
  - projection of the rendered request into `LanguageModelInput`, including a JSON Schema per tool;
  - a `StreamAccumulatorView` to pass to `mapChunk`;
  - finalize and normalize.

  All three already exist, Effect-free, in `@agentick/model` (`canonical-projection.ts`,
  `stream-accumulator.ts`, `defaultFinalizeStream`). The layer is wiring, not new code.
  Confidence: **high** for the type fit. **Moderate** on "wiring, not new code" until it is
  written.

  _Superseded 2026-10-06 (ground floor, constraint 2): written. `collect` lowers the IR to a
  `RenderedTree`; the drive projects it with the adapter's `project` or `defaultProject`;
  `Model.Generate` takes a `LanguageModelInput` and streams through `generateStream` over a real
  `LanguageModelAdapter`. The kernel's `ModelRequest`/`ModelAdapter` and the type-fit test are
  deleted; the scripted double is a `LanguageModelAdapter`. Wiring, not new code, held: the kernel
  gained no projection or accumulation code; `@agentick/model`'s `GenerateOptions` gained
  `providerTools` and `providerOptions`._

## Findings this week

- **The journal is a tree (U21, done after the verdict, uncommitted).** The drive runs as the
  `loop:drive` procedure and each tick as a `loop:tick` procedure inside it. `model:generate` and
  `tool:dispatch` take their parent from the tick's `ctx.op`, so the fixture run reads
  `loop:drive › loop:tick › model:generate / tool:dispatch`, and a second drive of the same
  execution is a second `loop:drive` record. `Execution.Start/Tick/End` are gone: start and end
  work is the drive handler's entry and its `catch`/tail, and the stop decision is the tick's
  innermost after-hook, `stopWhenNoToolCalls`. The scope path (containment) and the op parent
  (causality) are both on every record; the page shows both. Confidence: **high**.
- **`use` names two relationships.** On `Owner` it means "owns"; on `Harness` and `Procedure` it
  means "intercepts". The vocabulary lint covers `child/derive/extend/attach/scoped` and `fork`.
  It does not cover `use`, and cannot until one of the two is renamed. Confidence: **high**.
- **Two inventory rows marked "carried" did not hold, and are fixed and pinned:**
  - An empty model turn wrote an empty assistant entry (S 6.1). Some providers reject an empty
    assistant message.
  - A closed session harness refused only `send` (S surprise 5). Before the fix, `drive` wrote a
    lease and then failed with `OwnerClosed`, and `answer` and `appendEntry` went through.
- **"Canceled with a result resolves" (S 9.5) is not carried as stated.** A cancelled drive's
  `result` rejects with a typed `OwnerClosed`. The partial work is on the timeline (an assistant
  entry marked `interrupted`, the finished tool results appended) and on the record (status
  `interrupted`), and a `Loop.Drive` hook observes `interrupted`. That is pinned by a test. The handle
  never resolves with the partial. Confidence: **high**.
- **Limit, pinned: code is not data.** On a re-drive, a tool that the memoized request showed but
  the current render no longer declares comes back as `ToolNotFoundError`. "A tool the model was
  shown always dispatches" holds within one render and across re-drives whose render is
  unchanged.
- **Interceptor errors are not wrapped.** The kernel wraps foreign failures only at the two
  foreign boundaries it owns: the model stream (`StreamFailed`) and the tool handler
  (`ToolHandlerError`). A hook that throws a plain `Error` is journaled with that error. The
  every-failure-path test excludes user hooks for this reason. Confidence: **high**.
- **Inventory rows marked "carried" that the kernel does not carry:**
  - principal attribution on store calls (S 1.4): the store protocols take no principal;
  - a handle `status` (S 14);
  - unsubscribing an interceptor by identity (R§3): the registry has no remove;
  - the duplicate-copy guard (R§10);
  - cost per tick (L§6, X§6): "by reuse" means at conversion; the kernel computes no cost.

  None is pinned by a test. Each is a phase-3 or conversion item, not a kernel defect.

- **One scheduler entry, measured.** In the fixture run, one execution with 8 steps made 27
  fenced record writes. That is the per-step write smell, measured.

## The three TLC-found corrections and the one accepted special case

1. **Children in a Set (week 1).** `AsyncDisposableStack` has no removal, so a session-lived owner
   must forget closed children. Week 3 deleted `Owner.child`. `owner.use(new Owner(...))` now
   adopts a nested owner into that Set: closed before any resource, newest first, forgotten once
   it closes. The collectability test still holds.
2. **Revision fence (2b).** A compare-and-set on the lease value allowed a double effect, found by
   TLC. The fence is the record revision (`putIf(record, expected)`), and claim and release are
   fenced writes too.
3. **Finalizer owner (2a).** `Execution.End` ran under its own owner, because the drive's owner
   had already started cancelling during teardown. Since U21 the end work runs inside the
   `loop:drive` run that owner already admitted and waits for, so it needs no second owner.
4. **Accepted special case (2a): render on memo hit.** A memoized render stores only the
   serializable request, so the loop renders once more, unmemoized, to rebind tool handlers.

## Smells left

- **Per-chunk entry rewrite:** the assistant entry is re-`put` per chunk, and each step write
  bumps the record revision (27 revisions for 8 steps above). A real store wants chunk appends and
  batched step commits.
- **Inbox answer cache:** it grows per message id, including every scheduler firing, with no TTL.
- **Uncancelled lease-expiry entries:** they are never cancelled; a stale wake is a no-op.
- **New this week:** `Scope.child` per drive builds an interceptor registry and a bus node per
  drive. They are cheap but unmeasured.

## Week 3, part by part

- **Part 1:**
  - **Scope:** `Scope` in `runtime/scope.ts`; `Owner.child` deleted; `Context.child` →
    `derive`; `registry.child` → `extend` (the registry moved to `runtime/`).
  - **Bus:** `BusNode` with `attach`, local publish, fan-in, closing with its scope.
  - **Journal:** `journal.scoped` filters by address path.
  - **Inbox and harnesses:** inbox addresses are paths, and every harness takes a `Scope`.
  - **Lint:** a vocabulary lint, plus the no-Effect import lint, which did not exist before.
  - **Inbox on Scope:** `Scope` carries `inbox`, which the brief's interface omits, because a
    harness opens its address there.
- **Part 1b:**
  - **`stream(schema)`:** one `procedure()` branching on the declaration.
  - **End record on settle:** close → succeeded, error → failed, cancel → interrupted.
  - **Middleware:** `pipeThrough` as the middleware form.
  - **Cancellation:** `ctx.signal` cancels.
  - **Backpressure:** pull-based, so the source's highWaterMark governs.
  - **The model step:** `Model.Generate` is a streaming operation.
  - **Events:** a bounded `events` stream that delivers what it buffered, then errors with
    `EventsOverflow` where the gap begins.
- **Part 2:**
  - **Copied module:** v2's error module copied whole (9 files). `types/spec/` now mirrors
    `packages/spec/src/` so the copies resolve byte-identical.
  - **Kernel errors:** every kernel error extends `AgentickError`, with a literal `_tag`, one
    registration and payload as fields.
  - **v2 classes reused:** `AddressNotFound`, `HandlerError`, `AskTimeout`, `WriteFailed`,
    `SessionClosedError`, `ToolNotFoundError`, `ToolValidationError`, `ToolHandlerError`,
    `StreamFailed`, and `UnstableTree` for render non-convergence.
  - **Operation `E`:** `Operation<I, O, E>` infers `E` from a declared `errors: [...]` list. That
    is a deviation from a bare phantom parameter: it is inferrable, and the page can read it.
  - **Outcome face:** `procedure.outcome()` returns `Outcome<O, E | ProcedureErrorChannel>`, and
    the drive's tool step narrows it with `isTag`.
  - **`LifecycleHandlerError`:** copied because it lives in `substrate.ts`; it is never imported
    or raised, and a lint enforces that.
- **Part 3:**
  - **Ported claims:** the 38 ported claims stay green.
  - **NOT-PORTED:** all 8 re-examined and kept; two now name the kernel tests that pin their
    substance.
  - **Inventory claims:** 10 new tests named after inventory rows. Two found gaps, now fixed;
    one pins a limit.
  - **Model contract:** extracted verbatim. `sync-types.mjs` gained a second root
    (`packages/model/src` → `types/model/`) and verbatim inline `import()` types, allowed when
    they resolve to a generated file.
  - **Scripted adapter:** it keeps its chunk-level script (`say`, `call`, `finish`, `hold`,
    `fail`) over the real delta vocabulary. The real `scriptedAdapter`'s step shape cannot express
    a hold or a failure mid-stream, which the kernel's tests need.
- **Part 4:**
  - **The page:** `page/` (serve, extract, a fixture run, index) shows paths as text and serves
    no source.

## What the spec-neutralization PR would contain (if yes)

**Interface changes.** The kernel's shapes become the protocol:

- `Owner`, `Scope`, `Context.derive`, `operation()` with `errors`, and `procedure()` with its
  outcome face;
- `Outcome` as the result type; `BusNode`; `Journal` with `scoped`.

**Files to rewrite.** These are the files of `packages/spec/src` that import `effect` today:

- 28 files: 26 under `protocol/`, plus `data/tool-handler.ts`, `data/ops.ts` and `data/inbox.ts`.
- The heaviest are:
  - `protocol/loop-executor.ts` and `protocol/executor.ts`;
  - `protocol/journal.ts`, `protocol/promise-view.ts` and `protocol/tasks-harness.ts`;
  - `protocol/tool-executor.ts`, `inbox.ts`, `middleware.ts`, `factory.ts` and `event-log.ts`;
  - the state, skills, resources and knobs harness protocols.
- My grep counts 72 lines carrying an Effect or Stream type across those files. That does not
  reproduce the charter's "39 Effect-typed protocol signatures". The count method differs, and I
  did not establish which 39 the charter meant. Confidence in the 39: **low**.

**Import extensions.** The PR should also emit `.ts` import specifiers (or set
`rewriteRelativeImportExtensions`), so the protocol runs from source under Node without a hook.

## What the loop-executor strangler would touch first

1. **The model executor shell.** Replace it (`LanguageModelExecutor`, about 2.7k lines of Effect
   command and stream plumbing) with `Model.Generate` over `@agentick/model`'s projection,
   accumulator and finalize. The type fit is proven above. This is the smallest, best-bounded swap.
2. **Then the drive itself.** Swap `loop-executor/src/harness.ts`'s tick loop for `drive()` +
   `step()`. That carries the record-held cursor, so resume stops dropping the send's directives.
3. **Leave for later:** session, tools registry and compilers.

## Undecided — for Ryan (inventory §7)

| id  | question                                              | inventory's recommendation                                                                                           |
| --- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| U1  | how much of ADR 100 branching is carried              | one verb, `fork({ anchor? })` (the kernel deliberately has no `fork` yet; the lint reserves the word)                |
| U2  | per-message visibility                                | carry as-is                                                                                                          |
| U3  | steer / queue semantics                               | steer = next-tick input, queue = fresh turn, drain before the decision                                               |
| U4  | structured output                                     | carry; drop the wrap-up tick's contract skip and validation on aborted runs                                          |
| U5  | `reflect` / `dryRun` as operations                    | yes: `Execution.Reflect`; `dryRun` = render + collect                                                                |
| U6  | tick failure retry                                    | a default `Loop.Tick` hook                                                                                           |
| U15 | journaling policy, bus retention and batching         | journal every op start/end, deltas bus-only; keep fan-in (done), cursor replay (not built), lazy publish (not built) |
| U17 | tier-4 ambient middleware                             | an explicit `ctx.interceptors`; `Scope.child` per drive already gives each drive its own extended registry           |
| U18 | `defineLoop` / `defineSession` / `defineToolExecutor` | drop                                                                                                                 |
| U20 | `session:persist` as the row event; `eager`           | carry both                                                                                                           |

Week 3 adds two decisions for Ryan:

- **The tick:** whether it becomes an operation, so the journal is a tree of op parents and not
  only of scope paths.
- **`use`:** which of the two meanings gives up the word.
