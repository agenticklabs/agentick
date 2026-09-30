# Crossings kit: build report

Status: **complete.** The approved design is built with the approved fixes: the cursor-based `iterate` / `readable`, run/abort/close handled internally, the generic `Carry` and I11. Invariants I1–I11 are proven by unit, type and model-based tests, and every gate is green. Nothing is committed; the lead commits.

## Files

Source (`packages/utils/src/crossings/`, 450 lines; the design estimated 250–300, and the cursor and carry account for the difference):

| File                   | Contents                                                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `owner.ts` (224)       | `createOwner`, `Owner<R, C>`, `CreateOwnerOptions`, `RunOptions<C>`, `ForkOptions<C>`, the close sequence, the cursor host |
| `cursor.ts` (110)      | `StreamCursor` (pull-per-`next()`), `iterableOf`, `readableOf`; internal, not exported                                     |
| `outcome.ts` (54)      | `Result`, `toResult`, `settle`, `asError`; internal except `Result`                                                        |
| `from-promise.ts` (21) | `fromPromise(fn)` and `fromPromise(fn, carry)`                                                                             |
| `errors.ts` (23)       | `OwnerClosed`, `Aborted`, `OwnerFailure`                                                                                   |
| `carry.ts` (7)         | `Carry<C>`                                                                                                                 |
| `index.ts` (11)        | public surface                                                                                                             |

Tests (`packages/utils/src/crossings/__tests__/`): `harness.ts` (leak-checked owners, the toy `FiberRef<string>` carry), `outcome.spec.ts`, `owner.spec.ts`, `streams.spec.ts`, `carry.spec.ts`, `owner.model.spec.ts`, `owner.type.spec.ts`, `effect-behavior.spec.ts`.

Leak helper: `packages/utils/src/testing/leak-check.ts` (`createLeakCheck`, exported from `@agentick/utils/testing`), plus `packages/utils/src/__tests__/leak-check.spec.ts` (positive controls).

Export: the `./crossings` subpath in `packages/utils/package.json` (exports, publishConfig.exports and typesVersions), following the convention for directory modules (`./loaders`). Browser-safe: it imports only `effect` and uses the `AbortController` / `ReadableStream` globals.

## API as built

This is the design's API plus the approved carry (`operation-context.md` §1):

```ts
interface Owner<R = never, C = never> {
  run<A, E>(effect: Effect<A, E, R>, options?: RunOptions<C>): Promise<A>;
  runResult<A, E>(effect: Effect<A, E, R>, options?: RunOptions<C>): Promise<Result<A, E>>;
  fork<A, E>(effect: Effect<A, E, R>, options?: ForkOptions<C>): void;
  acquire<A, E>(effect: Effect<A, E, R | Scope>): Promise<A>;
  defer(release: () => void | Promise<void>): void;
  iterate<A, E>(stream: Stream<A, E, R>): AsyncIterable<A>;
  readable<A, E>(stream: Stream<A, E, R>): ReadableStream<A>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  readonly state: "open" | "closing" | "closed";
}
interface ForkOptions<C = never> { readonly context?: C }
interface RunOptions<C = never> extends ForkOptions<C> { readonly signal?: AbortSignal }
createOwner<R = never, C = never>(options?: { layer?: Layer<R>; onFailure?; carry?: Carry<C> }): Promise<Owner<R, C>>;
fromPromise<A>(fn: (signal) => Promise<A>): Effect<A, unknown>;
fromPromise<A, C>(fn: (signal, context: C) => Promise<A>, carry: Carry<C>): Effect<A, unknown>;
interface Carry<C> { read: Effect<C>; within: (context, effect) => effect }
```

Deviations and decisions, all accepted by the lead:

1. `fork` after close throws `OwnerClosed` synchronously.
2. Without `onFailure`, fork failures and failed releases go to `Effect.logError` on the owner's runtime. An `onFailure` that throws is logged too, and the original failure is still logged.
3. A run that interrupts itself is a defect, not `OwnerClosed`.
4. A parallel `Cause` goes on `error.cause` only when the error has no `cause` of its own.
5. Internal mechanics differ from the design's recipe; the evidence is under Effect surprises:
   - `run` forks into the FiberSet and handles the signal itself: it never starts when already aborted, interrupts the child fiber on abort, and removes its listener.
   - `close` clears the FiberSet before closing the scope.
   - Every scope close is `Effect.uninterruptible` (the Effect bug below).
   - `iterate` / `readable` use one cursor over `Stream.toPull`: each `next()` or read is one pull, run as an owned fiber, and the stream's resources sit in a child of the owner's scope.
6. Decided while building: **after close, an iterator is done even if it still holds buffered elements from a pulled chunk** ("ends when the owner closes"). Pinned by a test.
7. `context` with no carry: `C = never` makes `context?: never`, so passing a value is a compile error (type test). `{ context: undefined }` still typechecks and is harmless.
8. `iterate` / `readable` take no context; pulls run without the caller's carried context. Listed under known gaps in the README.

## Invariants → tests

"M" means the model suite asserts it over 1,000 random command sequences and schedules.

| #                    | Tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1 runtime           | `owner.spec`: "run, runResult, fork and acquire read a service from the owner's layer", "acquire's release runs with the owner's context"; `streams.spec`: "iterate and readable read a service from the owner's layer"                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| I2 fidelity          | `owner.spec` "I2 fidelity" (5); `outcome.spec` (12: identity, instanceof, Error vs non-Error defect, parallel cause, an existing cause preserved, typed failure wins over a parallel defect, self-interrupt is a defect, `toResult` per outcome); M: every Run outcome                                                                                                                                                                                                                                                                                                                                                                                                      |
| I3 no orphans        | "close interrupts every forked fiber" (25 forks, supervisor count 0); "close releases an abandoned iterator's upstream, leaving no fiber"; M: zero live fibers after every sequence and at the moment each release runs                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| I4 close once        | "1/2/50 concurrent close() calls resolve together; each release once, in reverse"; "a throwing release reaches onFailure and later releases still run"; "owned work stops before releases run"; M: CloseConcurrently(k ≤ 8), exactly-once, exact reverse order of defers, every acquired resource released, release-failure count                                                                                                                                                                                                                                                                                                                                           |
| I5 after close       | "run, runResult and acquire reject OwnerClosed; fork throws it; defer runs at once"; "while closing, new work is refused and a defer still runs"; "I5: after close, a new iterator yields nothing and never starts the stream"; "after close, a new readable is empty"; M: every command issued after Close                                                                                                                                                                                                                                                                                                                                                                 |
| I6 close interrupts  | "a never-resolving run rejects OwnerClosed promptly" (500 ms bound); "an acquire in flight at close finishes acquiring, rejects OwnerClosed, and is still released"; M                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| I7 abort ↔ interrupt | 6 tests (abort interrupts the child and rejects `Aborted` with the reason; runResult as a value; an already-aborted signal never starts the effect; no listener left; interrupting `fromPromise` aborts its signal; rejection identity kept); `carry.spec` "aborting the outer run reaches the inner run through the fromPromise signal"; M: RunSignalled(abort before / during / never)                                                                                                                                                                                                                                                                                    |
| I8 iterate           | `streams.spec` "I8 iterate" (10): break interrupts a **synchronous infinite** upstream and its finalizer runs before `return()` resolves; no value after `return()`; `return()` during a pending `next()` settles it as done; a typed failure throws once, then done; a defect throws an Error once, then done; `next()` after the end stays done; independent iterations; close ends a waiting iterator and runs the finalizer; close releases an abandoned iterator; after close nothing starts. M: Iterate(length, stop at): exact prefix; the full count unless closed first; **at the moment the consumer settles, the upstream is finalized and produced = received** |
| I9 readable          | `streams.spec` "I9 readable: backpressure is exact at Effect-chunk granularity" (8): "single-element chunks: zero elements pulled beyond demand"; "multi-element chunks: at most the rest of one chunk beyond demand" (chunks of 4: pulled after reads 1..9 = `[4,4,4,4,8,8,8,8,12]`); "iterate has the same bound"; `cancel()` interrupts upstream and awaits its finalizer; `cancel()` during a pending read interrupts the in-flight pull; failure errors the readable with the typed error; close ends it; after close it is empty. M: Readable(length, stop at), same obligations as Iterate                                                                           |
| I10 no unhandled     | the leak check records `unhandledRejection` / `uncaughtException` around every crossings test and every model run and fails on any; "without onFailure, failures reach the owner layer's logger at error level, never unhandled" (asserts level ERROR, the fork's `Cause` with its defect, and the release's Error); "an onFailure that throws is logged, and close still resolves"                                                                                                                                                                                                                                                                                         |
| I11 context carry    | `carry.spec` (6): run/runResult restore the context (and default without one); fork restores it; `fromPromise` hands the callback the fiber's context; "out through fromPromise and back through run({ context }) arrives unchanged across nested hops" (6 hops, every level checked); "interleaved hops each keep their own context" (20 concurrent, jittered, depths 1–4); abort propagates across a hop. M: Hop(depth 0–4) under the scheduler: every level sees its own context, and it resolves to that context or rejects `OwnerClosed` only after close was requested                                                                                                |
| onFailure            | "a forked failure is reported once, with its cause"; "an interrupted fork is not a failure"; "a fork that interrupts itself is not reported"; M: reports = exactly the failed forks, one `Planned` failure each                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| createOwner          | "a failing layer rejects createOwner and releases what the layer acquired"; "Owner is AsyncDisposable"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| types                | `owner.type.spec` (via the public `@agentick/utils/crossings`): `run` is `Promise<A>`; `runResult` keeps `E`; a service outside `R` is a compile error on run/fork/iterate/readable; only `acquire` accepts `Scope`; `await using` compiles; **without a carry, `context` is a compile error on run and fork**; with a carry, `context` is typed `C` in run/runResult/fork and in the `fromPromise` callback, and a wrong type is an error                                                                                                                                                                                                                                  |

The leak check (`createLeakCheck`) looks at four things:

- fibers, via `Supervisor.track` installed through the owner's layer;
- new pending Timeout/Immediate resources, by diffing `process.getActiveResourcesInfo()`;
- abort listeners, via `getEventListeners` on every signal the test created;
- unhandled rejections and exceptions.

It runs after every test in outcome, owner, streams, carry and model (each model run). The exception is `effect-behavior.spec.ts`, which deliberately leaves hung iterators and listeners behind.

## Model-based suite (`owner.model.spec.ts`)

- `fc.asyncModelRun` over weighted commands:
  - Run(ok | fail | defect | never)
  - RunSignalled(abort before | during | never)
  - Fork(ok | fail | never)
  - Defer(ok | throwing)
  - Acquire
  - Iterate / Readable(length 0–5, stop at 1–6)
  - Hop(depth 0–4)
  - Advance(1–4)
  - Close / CloseConcurrently(k ≤ 8)
- Up to 40 commands (`size: "large"`); Close has weight 1 against 3–6 for the rest, so most activity happens before close.
- `fc.scheduler()` owns every gate: the first step of each run, each stream element, each hop level and each "during" abort.
  - Advance releases tasks.
  - A generated boolean either drains the scheduler before the final close or closes with work still in flight.
  - So close-vs-run, close-vs-acquire, close-vs-pull, cancel-vs-pull, abort-vs-close and hop-vs-close all land in orders fast-check chooses and shrinks.
- The reference model is `closing: boolean`, plus per-command obligations. Some are checked when the command runs (state, fork throwing, defer after closed running synchronously); the rest after everything settles (the outcome table, bounded by when close was requested; release order and exactly-once; fork reports; stream prefixes and finalization; context identity).
- **Runs:** 1,000 per CI run (default; `CROSSINGS_RUNS=n` changes it). 1,000 runs take about 1 s. A 5,000-run soak passed (4.6 s). The crossings suite passed 3 runs in a row with no flakes.
- Coverage from an instrumented run of 1,000 sequences (the instrumentation was removed afterwards):
  - 1,086 hops resolved and 1,577 rejected by close;
  - iterators received 1–5 elements in 437 cases, readables in 483;
  - sequence lengths spread across 0–39 ids.
- **Mutation checks** (a bug planted, then reverted; `git diff` confirmed clean):

  | Planted bug                                | Model suite                                                                                   | Unit tests                                            |
  | ------------------------------------------ | --------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
  | close doesn't await FiberSet.clear         | fails after 1 run                                                                             |                                                       |
  | interruptible Scope.close (the Effect bug) | fails after 3 runs                                                                            | fails                                                 |
  | abort listener kept                        | fails after 4 runs                                                                            | fails                                                 |
  | carry ignored                              | fails after 1 run                                                                             | 5 fail                                                |
  | cursor never releases its scope            | fails after 1 run (after tightening; see below)                                               | 4 fail                                                |
  | readable highWaterMark 1                   | survives (every element is gated, so the prefetch is still blocked when the consumer settles) | 2 fail                                                |
  | buffered elements delivered after close    | survives (single-element chunks)                                                              | 1 fails                                               |
  | interrupted forks reported                 | survives (Effect never runs error handlers on an external interrupt)                          | "a fork that interrupts itself is not reported" fails |

- **Counterexamples found during development:** none against the real code. The real bug (surprise 1) came from a unit test before the model suite existed; reverting its fix fails the model suite within 3 runs.
- Two suite gaps surfaced by mutation and fixed:
  - no command left a signal un-aborted, so RunSignalled(never) was added;
  - consumers' finalization was only checked after teardown, so "finalized and produced = received at settle" was added.

## Effect 3.22.0 surprises

Each of 1–12 is pinned in `__tests__/effect-behavior.spec.ts` (16 tests) unless noted, so an upgrade that changes one fails that suite. The original probe scripts are in `scratchpad/probe/`.

1. **A release can be silently skipped (bug; also in 3.22.2).**
   - The trigger: an `acquireRelease` whose fiber is interrupted while its acquire is waiting on an async boundary. The acquire still completes, because it is uninterruptible, and registers the release.
   - `addFinalizer` captures the acquiring fiber's FiberRefs, which include `currentInterruptedCause`.
   - When another fiber runs `Scope.close`, the finalizer patches that cause into the closing fiber, and `ensuring`'s `restore` interrupts it before the release runs.
   - Result: the release is skipped, the other finalizers still run, and close exits with an interrupt failure.
   - Workaround: `Effect.uninterruptible(Scope.close(…))`.
   - Pinned: "an acquireRelease interrupted mid-acquire registers a release that a plain Scope.close from another fiber skips".
2. **`Stream.toAsyncIterableRuntime`: `next()` after the stream ended never settles.** The async-iterator protocol is broken.
3. **The same after the stream failed**: the error is thrown once, then `next()` hangs.
4. An interrupted stream rejects `next()` with an `InterruptedException` rather than ending.
5. **Parked fibers**: the adapter's fiber waits at a latch between elements, and a completed `interruptWhenDeferred` deferred never reaches it. Its finalizer doesn't run, and the fiber lives outside any owner.
6. **`Stream.interruptWhenDeferred` does not end a synchronous upstream**: 1,000 more values after the deferred completed, finalizer not run. It does end an asynchronous upstream (pinned both ways).
7. **`Stream.toReadableStreamRuntime` starts at construction and pulls ahead**: 2 elements pulled with 0 reads, `reads + 2` after. Its parked fiber also ignores the deferred.
8. **`runPromiseExit(…, { signal })` never removes its abort listener**: 2 completed runs leave 2 listeners.
9. **…and still starts the effect when the signal is already aborted**: `Effect.sync` ran, and the exit was Success.
10. **`FiberSet.run` forks a daemon**: interrupting the awaiter leaves the child running.
11. **A `FiberSet` made first in a scope is finalized last**: releases run while its fibers are still live. Order observed: `["release", "fiber"]`.
12. Finalizers: a dying finalizer doesn't stop the others; `addFinalizer` on a closed scope runs it at once.
13. **`catchAllCause` / `tapErrorCause` never run on an external interruption.** Only self-interruption reaches error handlers. (Pinned in effect-behavior.spec.)
14. **`Effect.logError(message, cause)` moves a `Cause` argument out of the message into the log's `cause` field**: the message becomes `["Owner fork failure"]`. Non-Cause arguments stay in the message array. (Pinned by the default-logger test in owner.spec.)

### Minimal upstream reproduction for surprise 1 (not filed)

```js
// effect@3.22.0 and 3.22.2, Node 24: node repro.mjs
import { Effect, Exit, Fiber, Scope } from "effect";

const scope = Effect.runSync(Scope.make());
let released = false;

const fiber = Effect.runFork(
  Scope.extend(
    Effect.acquireRelease(Effect.sleep(10), () =>
      Effect.sync(() => {
        released = true;
      }),
    ),
    scope,
  ),
);
await new Promise((resolve) => setTimeout(resolve, 1));
fiber.unsafeInterruptAsFork(fiber.id());
await Effect.runPromise(Fiber.await(fiber));

const exit = await Effect.runPromise(Effect.exit(Scope.close(scope, Exit.void)));
console.log({ released, close: exit._tag });
```

- **Observed** on 3.22.0 and 3.22.2 (both run here): `{ released: false, close: 'Failure' }`; the cause is an interruption.
- **Expected:** `{ released: true, close: 'Success' }`. The acquire completed, so its release must run when the scope closes.
- **Cause:** `internal/fiberRuntime.js` `addFinalizer` captures `runtime.getFiberRefs()` at acquire time, and that includes `currentInterruptedCause` (a FiberRef). When the finalizer runs on the closing fiber it patches those refs in, and `ensuring`'s restore then sees a non-empty interrupted cause and interrupts before `finalizer(exit)` runs.
- **Workaround:** `Effect.uninterruptible(Scope.close(scope, Exit.void))` releases correctly.

The script is at `scratchpad/effect-release-skip-repro.mjs`.

## Gates

- `npx turbo run typecheck --continue`: **121/121**, 0 errors
- `npx vitest run packages/utils`: **31 files, 383/383**
- crossings suite (`packages/utils/src/crossings`): 90/90, three runs in a row
- model suite: 1,000 runs (CI default) and a 5,000-run soak, both green
- full `npx vitest run` (Node 24 engines in place): **896 files passed, 5 skipped; 8,591 tests passed, 111 skipped, 4 todo; exit 0**
- `oxfmt --check`: clean. `oxlint packages/utils/src`: 0 warnings, 0 errors
- NUL scan of all 94 changed/new files: clean

## Exact changed-file list (mine)

New:

- `packages/utils/src/crossings/{carry,cursor,errors,from-promise,index,outcome,owner}.ts`
- `packages/utils/src/crossings/__tests__/{harness.ts,outcome.spec.ts,owner.spec.ts,streams.spec.ts,carry.spec.ts,owner.model.spec.ts,owner.type.spec.ts,effect-behavior.spec.ts}`
- `packages/utils/src/testing/leak-check.ts`
- `packages/utils/src/__tests__/leak-check.spec.ts`

Modified:

- `packages/utils/README.md`: a Crossings section with real output, the chunk-granularity statement, the adapter warning, API tables for `/crossings` and `createLeakCheck`, known gaps, and "Verified by" entries
- `packages/utils/package.json`: the `./crossings` subpath (exports / publishConfig.exports / typesVersions), the `fast-check@^4.10.2` devDependency, engines
- `packages/utils/src/testing/index.ts`
- `package.json` (root): `"engines": { "node": ">=24" }` added
- `.github/workflows/ci.yml`: test matrix `[22, 24]` changed to `[24]` (release and deploy-docs were already on 24)
- `pnpm-lock.yaml`: +17 lines (the importer entry, `fast-check@4.10.2`, `pure-rand@8.4.2`)
- `engines.node` changed from `">=20.19"` to `">=24"` in `packages/*/package.json` for: agentick, app, client-angular, client-core, client-extensions, client-react, client, cluster-broker, cluster-net, cluster-redis, cluster-ws, cluster, code-host, code, compiler-react, compiler, completions, connector, credentials, elicitation, eval, formatters, gates, gateway, knobs, live, loop-executor, mcp, model-ai-sdk, model-anthropic, model-chatjimmy, model-executor, model-google, model-openai, model-typesafe, model, prompts-react, prompts, pubsub, resources, runtime, sandbox-docker, sandbox-lambda, sandbox-local, sandbox, session-store-postgres, session, skills, spec-conformance, spec, state, store, subscriptions, tasks-store-postgres, tasks, telemetry-otlp, timeline-fs, timeline-postgres, timeline, tool-executor, tool, transport-http, transport-in-process, transport-unix-socket, transport-websocket, transport, utils. In `code-secure-exec`, `">=24.0.0"` was normalised to `">=24"`.

Not mine (dirty before I started): `docs/proposals/v2/{SPINE-COMPOSE-PLAN.md,blueprint/80-command-lifecycle-hooks.md,data-layer-plan.md,three-audiences-plan.md}` and untracked `docs/proposals/v2/blueprint/{103,113,115}-*.md`.

Not done: `docs/proposals/v2/STATUS.md` (left for the lead with the commit), and the upstream Effect issue (not filed, as instructed).
