# Crossings: design, implementation and test plan

Status: built (`packages/utils/src/crossings/`). §1–§2 are the original plan; where they differ from `packages/utils/README.md` (Crossings), the README and "Decided" below are current. Implements the contract in `crossings.md`. Effect 3.22.0 APIs named below were verified in `node_modules/effect/dist/dts` (Stream, FiberSet, Supervisor, Runtime, Effect).

## 1. The API

```ts
// @agentick/utils/crossings

export interface Owner<R = never> {
  /** Effect → Promise on this owner's runtime. Aborting `signal` interrupts the run. */
  run<A, E>(effect: Effect<A, E, R>, options?: { readonly signal?: AbortSignal }): Promise<A>;

  /** Same, but the outcome is a value, so typed failures stay typed (a rejected Promise can't carry a type). */
  runResult<A, E>(
    effect: Effect<A, E, R>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<Result<A, E>>;

  /** Background work held by this owner. Refused after close, like run. A failure is reported to `onFailure`, never swallowed. */
  fork<A, E>(effect: Effect<A, E, R>): void;

  /** Acquire a resource into this owner: released when the owner closes, in reverse order. */
  acquire<A, E>(effect: Effect<A, E, R | Scope>): Promise<A>;
  /** The Promise-land form: register a release to run on close. Runs immediately if already closed. */
  defer(release: () => void | Promise<void>): void;

  /** Stream → AsyncIterable. `break` / `return()` interrupts upstream. Ends when the owner closes. */
  iterate<A, E>(stream: Stream<A, E, R>): AsyncIterable<A>;
  /** Stream → ReadableStream. `cancel()` interrupts upstream; pull-based. Ends when the owner closes. */
  readable<A, E>(stream: Stream<A, E, R>): ReadableStream<A>;

  /** Interrupt owned work, end iterators and streams, run releases in reverse, dispose the runtime. Once. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  readonly state: "open" | "closing" | "closed";
}

export type Result<A, E> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: E }
  | { readonly ok: false; readonly interrupted: true; readonly reason: OwnerClosed | Aborted }
  | { readonly ok: false; readonly defect: unknown };

export function createOwner<R = never>(options?: {
  readonly layer?: Layer<R>; // the owner's context (services), built once
  readonly onFailure?: (failure: OwnerFailure) => void; // forked failures + failed releases: the escalation hook
}): Promise<Owner<R>>;

/** JavaScript → Effect. Interrupting the effect aborts `signal`. */
export function fromPromise<A>(fn: (signal: AbortSignal) => Promise<A>): Effect<A, unknown>;

export class OwnerClosed extends Error {
  readonly _tag = "OwnerClosed";
} // use after close; close interrupting a run
export class Aborted extends Error {
  readonly _tag = "Aborted";
  readonly reason: unknown;
} // the caller's signal
export type OwnerFailure =
  | { readonly kind: "fork"; readonly cause: Cause<unknown> }
  | { readonly kind: "release"; readonly cause: unknown };
```

### Error mapping at the Promise edge (`run`)

| Effect outcome                      | `run`                                                                   |
| ----------------------------------- | ----------------------------------------------------------------------- |
| success `a`                         | resolves `a` (same reference)                                           |
| typed failure `e`                   | rejects with `e` itself (identity preserved; no wrapper)                |
| defect `d`                          | rejects with `d` if it is an `Error`, else `new Error(…, { cause: d })` |
| interrupted by close                | rejects `OwnerClosed`                                                   |
| interrupted by the caller's signal  | rejects `Aborted` with `signal.reason`                                  |
| several failures (parallel `Cause`) | rejects with the first typed failure; the full `Cause` on `error.cause` |

`runResult` returns the same outcomes as a value. That exists because TypeScript can't type a Promise rejection, and the design says typed errors stay typed.

## 2. Implementation

About 250–300 lines in `packages/utils/src/crossings/`:

| File              | Contents                                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `owner.ts`        | `createOwner`, the `Owner` object, the close sequence                                                     |
| `outcome.ts`      | `Exit` → resolve/reject and `Exit` → `Result` (the table above)                                           |
| `from-promise.ts` | `fromPromise` via `Effect.tryPromise` (whose `try` receives an `AbortSignal` that aborts on interruption) |
| `errors.ts`       | `OwnerClosed`, `Aborted`, `OwnerFailure`                                                                  |
| `index.ts`        | exports                                                                                                   |

**Pieces, per method:**

- **Runtime:** `ManagedRuntime.make(layer ?? Layer.empty)`, built once in `createOwner` (awaited, so a failing layer rejects `createOwner`).
- **Owned scope:** `Scope.make()` (sequential: releases in reverse), run on the owner's runtime. `defer` adds a finalizer; `acquire` runs the effect with `Scope.extend(effect, scope)`, so its `acquireRelease` finalizers attach to the owner.
- **Owned fibers:** one `FiberSet` created in the owner's scope. `run` and `fork` both fork into it (`FiberSet.run`), so closing interrupts every in-flight `run` and every forked fiber. Completed fibers leave the set on their own.
- **`run`:** `runtime.runPromiseExit(FiberSet.run(set, effect).pipe(Effect.flatMap(Fiber.await)), { signal })`, then the outcome table. The signal passes to Effect's own `runPromiseExit` option.
- **`fork`:** `FiberSet.run(set, effect.pipe(Effect.tapErrorCause(reportUnlessInterrupted)))`: a failure goes to `onFailure`; interruption by close is not a failure.
- **`iterate`:** `Stream.toAsyncIterableRuntime(runtime)(stream.pipe(Stream.interruptWhenDeferred(closed)))`. `return()` closes the iterator's own scope (Effect's adapter), and `closed` (a `Deferred` completed at close) ends every iterator.
- **`readable`:** `Stream.toReadableStreamRuntime(runtime)(stream.pipe(Stream.interruptWhenDeferred(closed)))`; `cancel()` interrupts upstream (Effect's adapter). Default strategy is pull-based (`highWaterMark` 1).
- **`close`:** one shared Promise, so concurrent calls resolve together:
  1. `state = "closing"`: `run`, `runResult`, `fork`, `acquire` now reject `OwnerClosed`; new iterators end at once.
  2. Complete `closed` (iterators and readables end).
  3. `Scope.close(scope, Exit.void)`: interrupts the `FiberSet` (in-flight runs reject `OwnerClosed`), then runs releases in reverse. Each release is wrapped so a failure is reported to `onFailure` and the rest still run.
  4. `runtime.dispose()`.
  5. `state = "closed"`. `close()` resolves; it never rejects because of a failed release (reported, not thrown).
- **`defer` after close** runs the release immediately (reported on failure), matching Effect's "add a finalizer to a closed scope runs it".

## 3. Test plan

Location: `packages/utils/src/crossings/__tests__/`. Dependencies: `fast-check` (dev). Every test file ends with the leak check (below).

### 3.1 Unit tests: one `describe` per invariant

| Invariant            | Tests                                                                                                                                                                   |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1 runtime           | a service from the owner's `layer` is read inside `run`, `fork`, `acquire`, `iterate`, `readable`                                                                       |
| I2 fidelity          | success identity; typed failure identity + `instanceof`; defect Error vs non-Error; parallel `Cause` → first failure + full cause; `runResult` for each                 |
| I3 no orphans        | fork N never-ending fibers → close → all interrupted (tracked via `Supervisor.track`)                                                                                   |
| I4 close once        | 1, 2 and 50 concurrent `close()` calls resolve together; each release runs exactly once, in reverse; a throwing release doesn't stop later ones and reaches `onFailure` |
| I5 after close       | `run`, `runResult`, `fork`, `acquire` reject `OwnerClosed`; `iterate` yields nothing; `defer` runs immediately                                                          |
| I6 close interrupts  | a never-resolving `run` rejects `OwnerClosed` within a time bound when the owner closes                                                                                 |
| I7 abort ↔ interrupt | aborting `run`'s signal → `Aborted` with the reason; interrupting a `fromPromise` effect aborts its signal; an already-aborted signal rejects without starting          |
| I8 iterate           | `break` interrupts upstream (upstream finalizer observed) within a bound; no value after `return()`; stream failure throws once from `next()` then done                 |
| I9 readable          | `cancel()` interrupts upstream; with a counting source, nothing is pulled beyond demand                                                                                 |
| I10 no unhandled     | a process-level `unhandledRejection` / `uncaughtException` hook installed in the test setup fails the run                                                               |
| `onFailure`          | a forked failure is reported once with its cause; a fork interrupted by close is not reported                                                                           |
| `createOwner`        | a failing layer rejects `createOwner` and leaks nothing                                                                                                                 |

### 3.2 Model-based property tests (the "proof" part)

`fast-check` `asyncModelRun` with a command set and a tiny reference model:

- **Model state:** `state`, number of in-flight runs, number of live forks, the ordered list of registered releases, open iterators, pending signals.
- **Commands:** `Run(ok | fail | defect | never)`, `RunAborted(abort before | during)`, `Fork(ok | fail | never)`, `Defer(throwing?)`, `Acquire`, `Iterate(take n, break at k)`, `Readable(pull n, cancel at k)`, `Close`, `CloseConcurrently(k)`.
- **After every command:** the real owner's observable state matches the model (state, in-flight counts via the supervisor, release order recorded so far), and each command's own outcome matches the outcome table.
- **Interleavings:** `fc.scheduler()` controls the order in which the promises inside the test resolve, so races (close during run, cancel during pull, abort during close, concurrent closes) are explored systematically rather than by timing luck. Failures shrink to the smallest command sequence and schedule that still fails.
- Runs: 1,000 sequences per property in CI, more locally on demand.

### 3.3 Type tests (`*.type.spec.ts`, `expectTypeOf`)

- `run` returns `Promise<A>`; `runResult` returns `Result<A, E>` with `E` preserved.
- An effect requiring a service not in `R` is a compile error on `run` / `fork` / `iterate`.
- `acquire` accepts `Scope` in the requirements; `run` does not.
- `Owner` is `AsyncDisposable` (`await using` compiles).

### 3.4 Leak check (shared helper in `@agentick/utils/testing`)

After each test: no fibers alive in any owner created by the test (supervisor), no pending timers (`process.getActiveResourcesInfo()` diff), no abort listeners left on signals the test created (a counting `AbortSignal` wrapper). Reused later by the framework suite during migration.

## 4. Order of work (after approval)

1. Node 24 minimum (`engines` in every package, CI matrix).
2. `errors.ts`, `outcome.ts` with their unit tests.
3. `owner.ts` + `from-promise.ts` with unit tests I1–I10.
4. Model-based suite.
5. Type tests, leak helper.
6. Report: invariants, run counts, any Effect behavior that surprised us.

Nothing outside `packages/utils` changes, apart from the `engines` fields.

## 5. Questions for Ryan

1. `runResult` alongside `run`, for typed failures: keep, or is `run` alone enough?
2. On a parallel `Cause` (several failures at once), reject with the first typed failure and put the rest on `error.cause`: OK?
3. `close()` never rejects; failed releases go to `onFailure`. OK, or should `close()` reject when a release failed?
4. Name: `Owner` / `createOwner`, or something else (`Lifetime`, `Boundary`, `Host`)?

## Decided (Ryan, 2026-09-30)

- Keep `runResult` alongside `run`.
- `close()` never rejects; failed releases go to `onFailure`.
- The name is `Owner` / `createOwner`.
- Parallel `Cause`: `run` rejects with the first typed failure; the error is never modified. `runResult`'s failed and defect results carry the full `cause` (Ryan, 2026-09-30).

## Decided in the fix pass (2026-09-30)

- Fibers start with `runFork(…, { immediate: false })` and join the owner's set before any user code runs; nothing runs on the caller's stack.
- `close()` starts the close once. Called while closing, it resolves at once (as Effect's `Scope.close` does); `whenClosed()` waits from anywhere.
- Close order: interrupt owned fibers in parallel, wait for interrupted `fromPromise` callbacks to settle, run releases in reverse, dispose an owned runtime. The wait is bounded by `gracePeriodMs` (default 5,000; `Infinity` waits); callbacks still pending are reported once as `unsettled` and close carries on (Ryan, 2026-09-30).
- Every release failure is reported once each (typed failures, defects, throws, rejections). A release rejecting `OwnerClosed` is not reported, like interruption.
- Owner close ends `iterate` with `OwnerClosed` (once, then `done`) and errors `readable` with `OwnerClosed` the moment close starts. A natural end, or one the consumer asks for, is `done`.
- `iterate` / `readable` take `{ context }`.
- `fork` returns `Forked<A, E>`: `interrupt()` (reason `Aborted`) and `whenDone(): Promise<Result<A, E>>`.
- `createOwner({ runtime })` shares a runtime and never disposes it; `layer` and `runtime` are exclusive.
