# Crossings kit review (Effect + JS runtime semantics)

Reviewer: Fable (independent). Date: 2026-09-30. Scope: review only; nothing changed.

## What was reviewed

Specs: `docs/site/specs/crossings.md`, `crossings-design.md`, `operation-context.md`, `system-model.md` (working-tree versions, 2026-09-30 ~11:05–11:22).

Implementation (untracked, `packages/utils/src/crossings/`, md5 of the exact bytes reviewed):

| file                              | md5                              |
| --------------------------------- | -------------------------------- |
| owner.ts                          | 9d9b9c3950cc378fe058c9794052a5e5 |
| cursor.ts                         | 50a0b756f09878735b3b8d52ccd1f2c2 |
| outcome.ts                        | 480ff941f5ce9ecb72173aec235cfbb4 |
| from-promise.ts                   | 054d6b7581ae4b6d160ab4521af99f36 |
| carry.ts                          | 4229d6a66a650f443290ea822cf07e5c |
| errors.ts                         | 8b9f948cb3208c41b1da5a03ad3b3a17 |
| **tests**/owner.spec.ts           | e05b8ea5e23aa0dba3d7433b13d9d432 |
| **tests**/owner.model.spec.ts     | c58bb5a3ae96709e0a26a271a76d53c3 |
| **tests**/streams.spec.ts         | 988bc07ef303b9fb817dd7893544e92c |
| **tests**/carry.spec.ts           | 6d579dde620db494128d070a5de6ba9c |
| **tests**/effect-behavior.spec.ts | 5fe1a5ecddcc39648ee9e9c175517919 |
| src/testing/leak-check.ts         | b1a972277137a3da474221f27c887912 |

The directory changed under me once during the review (iterate/readable went from `TODO` stubs to the cursor implementation; `carry.ts` appeared). Everything below is against the md5s above. Suite state: `npx vitest run packages/utils/src/crossings` → 7 files, 90 tests green; `tsc -p packages/utils/tsconfig.json --noEmit` clean.

Effect source verified at `node_modules/.pnpm/effect@3.22.0/node_modules/effect/dist/esm/` (file:line refs below are into that tree). Where I ran a probe, the script is in this scratchpad (`hang-probe.mjs`, `control-probe.mjs`, `owner-probe.mts`, `cursor-probe.mts`, `owner-cost.mts`).

## Verdict

The shape is right and the builder's diagnosis of Effect 3.22's adapters is correct on every point I could check (all five claims verified against source and reproduced by `effect-behavior.spec.ts`). The outcome table, the cursor design, and the test harness are above the bar for a core library. **Not shippable as-is**: there are two hang-class defects (a caller-blocking `fork`/`run`, and a reentrancy deadlock that a natural `defer(() => reader.cancel())` triggers), one silent-swallow defect (typed release failures never reported), and one crash on large chunks. All four are small fixes. Below them are design-level gaps that matter more for "core library any actor system would use" than for agentick's immediate migration: `fromPromise` interruption does not wait for the JS side, close latency is O(sum of teardowns), `fork` returns no handle, and iterators cannot distinguish "stream ended" from "owner died".

Confidence key: **high** = reproduced or read in source; **moderate** = source-based reasoning without a probe; **low** = judgment.

---

## Findings, ranked by consequence

### F1. `fork` and `run` start fibers through `Runtime.runSync`; a CPU-bound effect blocks the caller, an infinite cooperative loop hangs it forever — **high**

`owner.ts:108` and `owner.ts:185`: `Runtime.runSync(this.runtime)(FiberSet.run(this.fibers, effect))`.

Mechanism: `unsafeRunSyncExit` (runtime.js:174-189) forks the wrapper fiber with a `SyncScheduler` set as its `currentScheduler` FiberRef and calls `scheduler.flush()`. `FiberSet.run` → `Effect.forkDaemon` (FiberSet.js:194) → `unsafeMakeChildFiber` copies the parent's FiberRefs to the child (fiberRuntime.js:1639-1650), so **the owned fiber inherits the SyncScheduler**. Every cooperative yield the child takes (after `currentMaxOpsBeforeYield` ops, or explicit `yieldNow`) is a `scheduleTask` on that scheduler, and `flush()` (Scheduler.js:164-175) loops `while (tasks.buckets.length > 0)`. A fiber that never suspends asynchronously never leaves `flush()`. Only after flush completes does the scheduler set `deferred = true` and start delegating to the default scheduler.

Reproduced twice:

- `hang-probe.mjs` (pure Effect, same call shape): `Runtime.runSync(rt)(FiberSet.run(set, Effect.forever(Effect.sync(() => ticks++))))` never returns; killed at 4s.
- `owner-hang-probe.mts` (real `createOwner`): `owner.fork(Effect.forever(Effect.sync(...)))` never returns; killed at 8s.
- Control (`control-probe.mjs`): `Runtime.runFork(rt)(loop)` + `FiberSet.unsafeAdd(set, fiber)` returns in 0ms, loop runs 22k iterations in 30ms yielding to the event loop, `clear` interrupts it in 1ms.

Consequences: any `owner.fork` of a compute loop (a tokenizer, a JSON walk over a big payload, a retry loop with `Effect.yieldNow`) freezes the event loop until it finishes; `owner.run` of the same runs to completion _synchronously inside the `run()` call_ instead of yielding every 2048 ops as `Effect.runPromise` would. It also costs two fibers per `run` (the runSync wrapper plus the daemon child).

Fix: exactly what Effect's own `FiberSet.runtime` does (FiberSet.js:227-237): `const fiber = Runtime.runFork(this.runtime)(effect); FiberSet.unsafeAdd(this.fibers, fiber)`. `unsafeAdd` is public API and already interrupts the fiber if the set is closed (FiberSet.js:126-129), so the race with close stays safe. `runFork` uses `fiber.start`, which runs the synchronous prefix on the caller's stack exactly as `Effect.runFork` does today, so no semantic change beyond removing the hang.

Test to add: `fork(Effect.forever(Effect.sync(...)))` returns within a bound and `close()` stops it; `run` of a 1e6-op sync loop lets a `setImmediate` fire before it completes.

### F2. Reentrancy deadlock: awaiting `close()` (directly or via a cursor) from inside a release never resolves — **high**

Two paths, both reproduced:

- `owner-probe.mts [m]`: `owner.defer(async () => { await owner.close() })` → `close()` hangs (release awaits `this.closing`, which awaits the scope close, which awaits the release).
- `cursor-probe.mts [D1]/[D2]`: `owner.defer(() => reader.cancel())` and `owner.defer(() => iterator.return())` hang. Cause: `cursor.end()` → `releaseScope()` → `cursorHost.release` (owner.ts:158) → owner not open → `this.close()` → same cycle.

The D1/D2 form is the dangerous one: "cancel my reader when the owner closes" is exactly what a consumer will write, and the system-model's `own`/`link` edges (to ends ⇒ from closes) make cycles routine.

Fix, cursor side (definite): when the owner is not open, `cursorHost.release` should not await the owner's close. The child scope is a fork of the owner's scope (cursor.ts:64) and will be closed by the owner's own `Scope.close`, in order; the cursor only needs to abort its pull and return. `release: (scope) => this.state === "open" ? this.closeReporting(scope) : Promise.resolve()` (after `ending.abort()`, which `end()` already does).

Fix, owner side (policy): the kit cannot detect "called from within my own release" without ambient context, which the design rules out. Options: (a) document that `close()` must never be awaited from a release and make the Node layer's edge propagation fire-and-forget; (b) expose `whenClosed: Promise<void>` separately from `close()` so observers never hold the closing promise; (c) have `close()` called during the release phase return an already-resolved promise (loses "concurrent closes resolve together" for that window). I recommend (a)+(b). Either way add the test: `defer(() => reader.cancel())` and `defer(() => iterator.return())` must not deadlock (I4 extension).

### F3. Typed failures in an Effect-side release are silently swallowed — **high**

`owner.ts:161-166` reports only `Cause.defects(exit.cause)`. `Scope.close` (fiberRuntime.js:1885-1900) wraps each finalizer in `core.exit(...)` and collects them with `exitCollectAll`, so a release that does `Effect.fail(e)` yields a `Fail` node in the close exit's cause, which `Cause.defects` skips.

Reproduced (`owner-probe.mts [a]`): `acquire(acquireRelease(void, () => Effect.fail(new Error(...))))` → `close()` → `onFailure` called 0 times. This contradicts the spec's "never drops work silently / failed releases go to `onFailure`".

Fix: report the whole cause unless interrupt-only: `if (!Cause.isInterruptedOnly(exit.cause)) this.report({ kind: "release", cause: exit.cause })`, and change `OwnerFailure.release.cause` to `Cause.Cause<unknown>` so `fork` and `release` failures have one shape (today `fork` carries a `Cause`, `release` carries the raw value). For `defer` (JS releases) wrap the thrown value with `Cause.die`. Test: an `Effect.fail` release reaches `onFailure`.

### F4. `buffer.push(...chunk)` overflows the stack on large chunks — **high**

`cursor.ts:50`: spreading a `Chunk` into `Array.prototype.push` puts every element on the argument stack. Reproduced (`cursor-probe.mts [C2]`): `iterate(Stream.fromChunk(Chunk.makeBy(300_000, ...)))` → `RangeError: Maximum call stack size exceeded`, thrown out of `next()` as a rejection. The cursor then never runs `finish()` on that path (the throw escapes before line 53), so the child scope stays open until the owner closes. Effect chunks are unbounded by design (`Stream.fromChunk`, `Stream.fromIterable(array)` chunks the _iterable_ but `Stream.make(...)`/`fromChunk` do not; `Stream.rechunk`, `groupedWithin`, `Sink.collectAll` produce arbitrary sizes).

Fix: keep the `Chunk` plus an index (`Chunk.unsafeGet(chunk, i)`), no copy at all, or `for (const a of chunk) buffer.push(a)`. Test: a 1e6-element single chunk iterates.

### F5. `fromPromise` interruption does not wait for the JavaScript side — **moderate-high**

`Effect.tryPromise` with a signal-taking callback (core-effect.js:580-588) is `Effect.async`; on interruption `Effect.async` aborts the controller and returns immediately (core.js:293-298); it never awaits the promise. Reproduced (`owner-probe.mts [b]`): a `fromPromise` callback that finishes 200ms after its signal aborts; `owner.close()` resolved in 1ms with the JS work still running. I3 ("after close, zero fibers started through this owner are still running") is true of fibers and false of the JS work those fibers started.

For a boundary kit whose selling point is "no orphans", this is the biggest semantic hole. Trio/structured-concurrency semantics are that cancellation _awaits_ the cancelled task's unwind; Node's `AbortSignal` conventions only abort. Recommend `fromPromise` default to abort-then-await: `Effect.async((resume, signal) => { const p = fn(signal); p.then(...); return Effect.promise(() => p.then(noop, noop)) })` so an interrupt aborts the signal and then waits for settlement (the canceler effect is awaited by the runtime). Offer an opt-out (`{ await: false }`) or a bounded grace (`Effect.timeout` on the canceler) for callbacks that ignore the signal. Add to the invariants: "after `close()`, every `fromPromise` promise started through this owner has settled" (or is documented as excluded).

### F6. `close()` latency is the sum of every owned fiber's teardown, not the max — **moderate**

`FiberSet.clear` (FiberSet.js:158-165) is `Effect.forEach(backing, fiber => Fiber.interruptAs(fiber, id))` with no concurrency option; `Fiber.interruptAs` = `interruptAsFork` then `await` (fiber.js:88-103). Reproduced (`owner-probe.mts [j]`): 5 forks each with a 100ms `onInterrupt` finalizer → `close()` took 511ms. FiberSet's own scope finalizer uses `Fiber.interruptAllAs` (signal all, then await all; FiberSet.js:94) and would take ~100ms.

Fix: `Fiber.interruptAllAs([...this.fibers], id)` (or `forEach(..., { concurrency: "unbounded" })`) in `shutdown` instead of `FiberSet.clear`. Keep the `FiberSet.clear` ordering property (fibers stopped before releases run; `effect-behavior.spec.ts` "made first in a scope, its finalizer runs last" documents why the set's own finalizer is not enough). Test: N fibers with T teardown close in ≈T, not N·T.

### F7. An iterator/readable ended by owner close is indistinguishable from a naturally completed stream — **moderate (design)**

`cursor.ts:46,54`: not-open → `{ done: true }`; any `host.exit` rejection (including `OwnerClosed`) → `.catch(() => undefined)` → `{ done: true }`. Reproduced (`cursor-probe.mts [C6]`). The spec asked for "ends when the owner closes", so this is by decision, but weigh the consequence for the stated goal (actors): a mailbox consumer cannot tell "mailbox drained" from "actor stopped mid-message". Prior art disagrees with silent completion: WHATWG `cancel(reason)` makes pending `read()` reject with the reason; Node signals `close` without `end` and exposes `readableEnded`; Trio raises `Cancelled` into the consumer.

Recommend: `readable` should `controller.error(new OwnerClosed())` and `iterate` should reject `next()` once with `OwnerClosed` (then done), matching how a stream _failure_ already behaves (I8). If silent completion is wanted for `for await` ergonomics, make it an option (`iterate(stream, { onClose: "end" | "throw" })`) with `throw` as the default for a general library. At minimum, stop coercing every `host.exit` rejection to done: only `OwnerClosed` should.

### F8. `iterate`/`readable` take no `context`, and each pull is a fresh fiber — **moderate**

`run`/`fork` take `ForkOptions<C>`; the stream adapters do not. Every pull runs in a new `FiberSet.run` fiber with the runtime's default FiberRefs, so `carry.read` inside a stream stage returns the default and no FiberRef state survives between pulls. For the ADR 91 spine this means a streamed tool result or channel frame is produced with no operation context unless the stream itself was built inside a `run({ context })`. Add `iterate(stream, { context })` / `readable(stream, { context })` wrapping each `pullOnce()` in `carry.within`. (Helper fibers forked by combinators are safe: `merge`, `mapEffect concurrency`, `buffer`, `async`, `fromQueue`, `throttle`, `schedule`, `broadcast`, `groupedWithin` all matched `runCollect` through both adapters in `cursor-probe.mts [C1]`; Effect forks them with `forkIn(scope)`/`forkScoped` into the pull scope, not as children of the pulling fiber — channel.js:264-445, stream.js:132-1171.)

### F9. `attachFullCause` mutates the caller's error object — **moderate**

`outcome.ts:35-44` defines `cause` on the rejected error when the `Cause` has more than one failure. Effect code commonly uses shared error instances (`const NotFound = new NotFoundError()`, `Data.TaggedError` singletons); after one parallel failure that instance carries a `cause` forever, and `canCarryCause` will then refuse to update it on the next run (stale cause). Recommend not mutating: reject with the error untouched and expose the full `Cause` through `runResult` (`{ ok: false, error, cause }`), which is the value-returning path the design created for exactly this kind of fidelity.

### F10. The close path runs on the default runtime, not the owner's — **moderate**

`owner.ts:147,162`: `Effect.runPromise(FiberSet.clear(...))` and `Effect.runPromiseExit(closeScope(scope))` use `Runtime.defaultRuntime`. The test "acquire's release runs with the owner's context" passes only because `Effect.addFinalizer` snapshots the acquiring fiber's FiberRefs and re-applies them at release (fiberRuntime.js:1305-1319), not because the closing fiber is the owner's. Finalizers added any other way (`defer`'s `Effect.promise` wrapper, a direct `Scope.addFinalizer`, `Stream.ensuring` inside a cursor scope closed by the owner) run with the default context: no owner logger, tracer, or supervisor, so the leak check does not see fibers they fork. Use `Runtime.runPromiseExit(this.runtime)` (dispose happens after, so the runtime is still valid). Also `Effect.runSync(Scope.make())`/`Scope.addFinalizer` on the default runtime are harmless (synchronous) but inconsistent.

The `closeScope` uninterruptible wrapper and its comment are correct: `addFinalizer` patches the acquiring fiber's FiberRefs, including `currentInterruptedCause`, onto the closing fiber (fiberRuntime.js:1314); `effect-behavior.spec.ts` "an acquireRelease interrupted mid-acquire…" pins it. Good.

### F11. `fork` returns `void`: no handle, no per-task cancel or completion — **moderate (design, actor fit)**

An actor needs to cancel one background task (a tool call, a timer) without closing the whole actor, and to await a task's outcome. Today the only cancellation granularity is `close()`. Recommend `fork` return a small handle (`{ done: Promise<Result<A, E>>; interrupt(): Promise<void> }`) or accept `{ signal }` like `run`. This also removes the pressure to create per-task owners (F14).

### F12. `Aborted` wraps `signal.reason` instead of rejecting with it — **low-moderate**

Node and the web platform reject with `signal.reason` itself (`fetch`, `events.once`, `timers/promises`, `stream.pipeline`); code written to `if (e === signal.reason)` or `e.name === "AbortError"` will not match. `Aborted.cause === reason` softens it. If the wrapper stays, say so in the contract; the typed `_tag` is a real benefit for Effect-side callers.

### F13. Model-based suite: the "model" is `{ closing }` — **low-moderate (test adequacy)**

`owner.model.spec.ts` is a strong stateful property test with per-command obligations, but the reference model the spec promised (in-flight counts, live forks, release order, open iterators) lives in the obligations, not in a model that is diffed after each step. The fc.scheduler only controls promises the test wraps in `schedule()`; Effect's own scheduling (microtasks after 2048 ops, `setTimeout` fallbacks) and all real timers are outside its control. See "What the tests still miss" below for the concrete gaps.

### F14. Per-owner cost and the runtime/lifetime conflation — **low-moderate (design)**

Measured (`owner-cost.mts`): `createOwner` + `run` + `close` ≈ 60–80µs; `fork(Effect.void)` ≈ 2µs; `run(Effect.succeed)` ≈ 4µs vs 0.7µs for raw `Effect.runPromise` (`owner-probe.mts [f]`). Fine for gateway/app/session owners. Not fine for per-message or per-operation owners: each `createOwner` builds a `ManagedRuntime` (layer build, memo map, its own scope) even for `Layer.empty`. The Owner bundles three concerns: services (runtime), lifetime (scope + fiber set), supervision (`onFailure`). For a general library, separate the expensive one: `createOwner({ runtime })` (share a built runtime; the owner adds only scope + fiber set) alongside `createOwner({ layer })`. This is not a `parent` (Ryan's "no parent" stands; ownership stays in the Node/Edge layer); it is reuse of an immutable value.

### F15. Minor

- `fromPromise` returns `Effect<A, unknown>`; a `catch` mapper (`fromPromise(fn, { catch })`) would keep E typed, and making the second parameter an options object now avoids a breaking change when `carry` and `catch` both exist.
- `iterableOf` returns an `AsyncIterable` whose iterator lacks `[Symbol.asyncIterator]() { return this }` and `throw()`; harmless for `for await`, but `AsyncIterableIterator` is the conventional return type.
- `readable`: `cancel(reason)` drops the reason; could become the `Aborted` reason for the upstream. `highWaterMark: 0` is the right choice (zero read-ahead; verified by I9 tests and `[C5]` pipeTo+abort).
- `outcome.ts:20`: self-interruption is reported as a defect (`InterruptedException`); reasonable, but absent from the outcome table in `crossings-design.md`. Both abort and close in the same tick → `Aborted` wins (owner.ts:196); document.
- `defer` during the release phase runs immediately, concurrently with in-order releases (`[d]`: `C,B,B-nested,A`); matches Effect's closed-scope rule; document the ordering caveat.
- Browser: `owner.ts`/`cursor.ts` use only `AbortController`, `ReadableStream`, `Symbol.asyncDispose` (a computed member key; on an engine without it the key becomes `"undefined"`, harmless). `leak-check.ts` is Node-only by design and lazily reads `process`. OK.
- `report` runs `onFailure` inside the failing fiber (owner.ts:105); a slow hook delays that fiber leaving the set. Acceptable.

---

## 1. Is `Owner` the right primitive? Prior art

**Yes as a boundary object; it is the composition Effect itself gestures at but never ships as one thing.** `ManagedRuntime` gives services + a layer scope but does not track fibers started through `runPromise` (dispose closes the layer scope; those fibers run on). `FiberSet.makeRuntimePromise` gives owned fibers but no abort hygiene (`runPromiseExit`'s signal never removes its listener, interrupts only the awaiter, and `fiber.start`s before checking `aborted` — runtime.js:204-224, all reproduced in `effect-behavior.spec.ts`). `Scope` gives ordered release. The stream adapters are broken for this use (verified: `toAsyncIterableRuntime` hangs `next()` after done/failure and parks a default-runtime fiber, stream.js:2266-2320; `toReadableStreamRuntime` starts at construction and enqueues ahead, stream.js:2181-2222; `interruptWhenDeferred` is a `mergeWith` race the synchronous side always wins, channel.js:214-220). Owner = those four, welded, with the Exit→Promise table. That is a legitimate library.

What is mis-shaped for general use:

- **Runtime and lifetime are fused** (F14). Actor systems create many lifetimes over one runtime.
- **`fork` has no handle** (F11). Every actor library (Akka `Cancellable`, OTP pids, Trio nursery `start_soon` + `CancelScope`) hands back something.
- **Close is both trigger and observer** (F2). OTP separates `stop` from `monitor`; Node separates `destroy()` from `'close'`. Add `whenClosed`.
- **Cancellation does not await the JS side** (F5). Trio does; Node does not; the kit's own I3 promise implies it should.
- **Silent end on owner close** (F7) departs from WHATWG/Node/Trio, all of which surface cancellation to the consumer.

What is right and should stay: `run`/`runResult` split (a rejection cannot carry `E`); typed `OwnerClosed`/`Aborted` with `_tag`; `acquire` + `defer` on one sequential scope; `state` tri-state; `Symbol.asyncDispose`; refusing `fork` after close instead of dropping; the pull-per-`next()` cursor with `highWaterMark: 0` (strictest correct backpressure; chunk-granularity is the honest bound and the tests state it); `Carry<C>` as read/within (minimal, framework-agnostic, exactly the Reader-monad hop; it composes with envelopes because `C` is a value).

Superfluous: nothing significant. `runResult` earns its place. `readable` could be derived by users from `iterate` (`ReadableStream.from` exists in Node 20+), but the kit's version has correct cancel semantics and `highWaterMark: 0`, which `ReadableStream.from` does not give you; keep it.

## 2. Semantics correctness

- **Outcome table**: correct against `Cause.failures`/`Cause.defects` ordering (left-most first). Typed failure identity and `instanceof` hold (verified by tests). Defect wrapping is right. Parallel cause: first failure + full cause, but via mutation (F9). Self-interrupt as defect: correct behavior, undocumented.
- **Interruption attribution** (owner.ts:196): decided by JS-side flags, not the `Cause`'s `FiberId`s. Adequate; note both `FiberId.none` interruptions (abort and close) look identical in the cause, so the attribution genuinely cannot come from Effect here.
- **`runResult`**: same table as a value; correct.
- **Close ordering**: `state="closing"` synchronously → `FiberSet.clear` (sequential, F6) → releases in reverse → `managed.dispose()` → `"closed"`. Correct and tested. `close()` never rejects: correct (`closeReporting` swallows into `report`), but F3 swallows typed release failures entirely.
- **Defer after close**: runs immediately; matches Effect's closed-scope rule (fiberRuntime.js:1904-1911). Correct.
- **Fork refusal**: synchronous throw of `OwnerClosed`; correct per decision. `FiberSet.unsafeAdd` would also interrupt a late fiber if the set were closed; the set is only closed at scope close, after `clear`, so the window is covered by `assertOpen`.
- **Abort handling**: listener added `{ once }` and removed after exit (verified, test + probe); already-aborted short-circuits without starting (correct, unlike `runPromiseExit`). Interrupt is `unsafeInterruptAsFork(FiberId.none)` on the owned fiber itself (correct; the design's earlier `Fiber.await` awaiter shape would have had the bug the builder found).
- **Cursor**: `next()` serialization via a promise chain is correct (concurrent `next()` → `[1,2,3,4,5,done,done]`, `[C4]`); settled-after-done holds; failure thrown once then done; `return()` interrupts the in-flight pull and closes the child scope before resolving (finalizer observed). Pull-per-fiber over `Stream.toPull` is sound: `channel.toPullIn` (channel.js:590-595) stores the executor in the scope and the pull is a plain effect re-runnable from any fiber; combinator helper fibers are scope-forked (verified by parity probe). Defects: F4 (big chunk), F2 (release path), F7 (silent end), F8 (no context).
- **Carry**: `within` applied only when `"context" in options` (so `{ context: undefined }` is a deliberate restore); `fromPromise(fn, carry)` reads then crosses with a 1-arity wrapper, so the `AbortController` is always created (tryPromise checks `evaluate.length >= 1`, core-effect.js:580). Correct. Nested-hop and interleaving tests are good.
- **Unverified**: nothing material; every Effect claim in `effect-behavior.spec.ts` matches the source I read.

## 3. Actor-system fit

- **Mailbox**: `iterate(Stream.fromQueue(q))` or an Effect-side consumer via `fork`. Works. Missing: distinguishing stop from drain (F7); per-task cancel (F11).
- **Supervision/escalation**: `onFailure` covers forked defects/failures and release failures (once F3 is fixed). It is a _report_, not a _decision_: no way for the hook to say "and now close me" other than calling `owner.close()` — which from inside a release deadlocks (F2). The Node layer's supervisor strategies need `whenClosed` and non-awaited propagation.
- **Per-actor owners**: fine at session granularity (~70µs); wrong at message granularity without runtime sharing (F14).
- **Cross-process context**: `Carry<C>` is exactly the right seam — the kit never inspects `C`, so envelope (de)serialization stays with the framework. One ergonomic gap: `fromPromise(fn, carry)` requires every JS callback author to have the carry in hand while `run` already knows it; an `owner.fromPromise` (or a `createCrossings(carry)` factory returning bound `createOwner`/`fromPromise`) removes the duplication and the chance of mixing carries.
- **Structured concurrency**: I3 holds for fibers; fails for JS work (F5) and for anything an effect `forkDaemon`s explicitly (those fibers are on the runtime and visible to the leak-check supervisor, but not in the owner's `FiberSet`; document this boundary and add a test that shows it).

## 4. Performance, footprint, browser

- `run`: ≈4µs (two fibers today; one after F1's fix) vs 0.7µs raw. `fork`: ≈2µs. `createOwner`+`close`: 60–80µs. `iterate`: ≈3.9µs/element on 1-element chunks (100k in 390ms vs 171ms `runForEach`, 335ms for Effect's adapter); `readable` ≈ same. All acceptable; chunking dominates, which is the honest lever.
- Listener churn: one add/remove per signalled `run`; fine.
- Per-iterator: one child `Scope`, one `FiberSet.run` fiber per pull (not per element). Fine.
- Close latency: O(sum) (F6).
- Browser: source is platform-neutral; test helper is Node-only by design.

## 5. Test plan adequacy

I1–I11 are the right _headline_ set. Missing invariants I would add:

- **I12 progress**: `fork`/`run` return control to the caller within a bound regardless of the effect's synchronous work (F1).
- **I13 reentrancy**: `close()`/`cancel()`/`return()` invoked from inside a release completes (F2).
- **I14 release fidelity**: every non-interrupt release failure (typed or defect, Effect or JS) reaches `onFailure` exactly once (F3).
- **I15 JS-side quiescence**: after `close()`, every `fromPromise` promise started through the owner has settled — or is explicitly excluded (F5).
- **I16 close latency**: `close()` with N fibers each with teardown T completes in ≈T (F6).
- **I9 addendum**: chunks of arbitrary size iterate (F4).

Bug classes the current model-based approach cannot see, and concrete tests:

- **Real timers / Effect scheduler**: `fc.scheduler` governs only test-wrapped promises; Effect's `MixedScheduler` (microtask→`setTimeout` after 2048 depth, Scheduler.js:98-126) and `Effect.sleep` are uncontrolled. Add a `TestClock`-driven variant (`TestContext` layer in the owner) for `sleep`-based teardown and timeouts, plus one wall-clock test per latency bound.
- **Synchronous throwing callbacks**: `onFailure` that throws (covered), `defer` that throws synchronously (covered), a `Carry.within`/`read` that throws or fails (not covered), a `fromPromise` callback that throws synchronously before returning a promise (tryPromise catches; test it), a `signal.reason` getter that throws (exotic; skip).
- **Thenables / non-native promises**: `fromPromise(() => thenable)`, `defer(() => thenable)`; Effect calls `.then` so it works, but nothing pins it.
- **Microtask starvation**: a `run` effect that spins on `Effect.yieldNow` for 10k iterations while a `setImmediate` waits; asserts the immediate fires (F1's cousin for `run`).
- **Reentrancy commands** in the model: `CloseFromRelease`, `RunFromRelease`, `IterateInsideRun`, `CancelReaderFromDefer`.
- **Uninterruptible regions**: `Run(uninterruptible sleep)` and `Fork(uninterruptible)` so close-time bounds are exercised.
- **Escaping fibers**: `run(Effect.forkDaemon(never))` → `close()` → the daemon still lives (document as expected; leak check must flag it).
- **GC/finalization**: not testable deterministically; instead assert no strong references survive close (`FinalizationRegistry` + `--expose-gc` in one opt-in test) for owners, cursors, and `AbortController`s.
- **Large chunk / large N**: 1e6-element chunk; 10k concurrent `run`s; 1k open iterators at close.
- **`Result` exhaustiveness at the type level**: a `switch` over `Result` with `satisfies never` (cheap, catches a fifth variant being added silently).
- **Property**: for any stream `s` and any stop point `k`, `iterate(s)` (broken at `k`) produces a prefix of `runCollect(s)` and the upstream finalizer runs exactly once — the `[C1]` parity across `merge`/`mapEffect`/`buffer`/`async`/`throttle` should be a property, not my probe.

`effect-behavior.spec.ts` is the best file in the set: a characterization suite that will tell you when an Effect upgrade changes the ground under the kit. Keep it and add the `SyncScheduler` inheritance fact from F1 to it.

## 6. Naming and API ergonomics

- `Owner` is fine and Ryan decided it. `createOwner` fine. `run`/`runResult`/`fork`/`acquire`/`defer`/`iterate`/`readable`/`close` read well as a group.
- `state: "open" | "closing" | "closed"` is good; add `whenClosed: Promise<void>`.
- `fork(): void` → return a handle (F11).
- `fromPromise(fn, carry)` → `fromPromise(fn, { carry, catch })` or `owner.fromPromise(fn)`.
- `iterate(stream, options?)` / `readable(stream, options?)` with `{ context, onClose }`.
- `OwnerFailure.cause` should be `Cause` in both variants.
- `Aborted` vs rejecting `signal.reason`: pick and document (F12).
- `Result` variant `{ interrupted: true, reason }`: consider `{ ok: false, interrupted: OwnerClosed | Aborted }` — one field, no boolean flag.
- `CursorHost`/`StreamCursor` are internal and fine.

## Recommendations, in order

1. Replace `Runtime.runSync(FiberSet.run(...))` with `Runtime.runFork(runtime)(effect)` + `FiberSet.unsafeAdd` in `fork` and `exit` (F1). Add the progress test.
2. Cursor `release` must not await the owner's close when the owner is not open (F2). Add `whenClosed`. Document "never await `close()` from a release"; make edge propagation in the Node layer fire-and-forget. Add the `defer(() => reader.cancel())` test.
3. Report every non-interrupt release cause; unify `OwnerFailure.cause: Cause` (F3).
4. Index into the `Chunk` instead of spreading (F4).
5. `fromPromise`: abort then await settlement on interrupt, with an opt-out (F5); add I15.
6. `Fiber.interruptAllAs` instead of `FiberSet.clear` (F6); add I16.
7. Surface owner close to stream consumers as `OwnerClosed` (or make silence opt-in) and stop coercing every host rejection to done (F7).
8. `context` on `iterate`/`readable` (F8).
9. Stop mutating errors; put the full `Cause` on `runResult` (F9).
10. Run the close path on the owner's runtime (F10).
11. `fork` returns a handle (F11); `createOwner({ runtime })` for shared runtimes (F14); `owner.fromPromise` or a bound factory (§3).
12. Promote `effect-behavior.spec.ts` facts + the F1 scheduler fact into the design doc's "Effect behavior that surprised us" section, and rewrite `crossings-design.md §2` (it still describes the abandoned `toAsyncIterableRuntime`/`interruptWhenDeferred`/`runPromiseExit(signal)` plan).
