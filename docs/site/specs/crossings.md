# Crossings: the Effect ↔ JavaScript boundary kit

Status: for Ryan's review, 2026-09-30. Nothing built until approved.

## Why

Production code crosses from Effect into plain JavaScript about 190 times: `runHarnessProtocol` 72, `Effect.runPromise` 44, `Effect.runFork` 41, `Effect.runSync` 19, `runDetached` 17. Almost all run on Effect's default runtime, which has no tracer, no scope and no owner context. Two bug classes follow directly:

- **Wrong runtime:** work runs without the owner's tracer and context (B-32 was this).
- **Orphan fibers:** `runFork` starts fibers no owner holds, so closing an app or session never interrupts them.

The kit makes every crossing go through one small, proven library, bound to an **owner** (a runtime plus a scope). Later, an owner is what a gateway, app and session each have; this spec covers only the kit.

## API

```ts
interface Owner {
  /** Effect → Promise, on this owner's runtime. `signal` abort interrupts the run. */
  run<A, E>(effect: Effect<A, E>, options?: { signal?: AbortSignal }): Promise<A>;
  /** Background work owned by this owner: interrupted when it closes. */
  fork<A, E>(effect: Effect<A, E>): void;
  /** Stream → AsyncIterable. `return()` (break) interrupts upstream. */
  iterate<A, E>(stream: Stream<A, E>): AsyncIterable<A>;
  /** Stream → ReadableStream. `cancel()` interrupts upstream; pull-based. */
  readable<A, E>(stream: Stream<A, E>): ReadableStream<A>;
  /** Close: interrupt owned work, run finalizers in reverse, once. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  readonly closed: boolean;
}

createOwner(options?: { context?: Layer; parent?: Owner }): Promise<Owner>;

// inward: JavaScript → Effect
fromPromise<A>(fn: (signal: AbortSignal) => Promise<A>): Effect<A, unknown>; // interruption aborts the signal
```

Everything in the framework that crosses the boundary uses only these. A lint rule then forbids raw `Effect.run*` outside the kit.

## Invariants (each one a test obligation)

| #   | Invariant                                                                                                                                                                                          | Proven by                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| I1  | Every crossing runs on the owner's runtime: a service in the owner's context is visible inside `run`, `fork`, `iterate`, `readable`.                                                               | property test over all four                       |
| I2  | Result fidelity: `run` resolves with the exact success value; a typed failure rejects with the same error object (identity and `instanceof`); a defect rejects with an `Error` carrying the cause. | unit + type tests                                 |
| I3  | No orphans: after `close()`, zero fibers started through this owner are still running.                                                                                                             | fiber supervisor count in tests                   |
| I4  | `close()` runs once: concurrent and repeated calls resolve together; finalizers run in reverse, each exactly once, even if some fail.                                                              | property test over random acquire/close sequences |
| I5  | After close: `run` rejects with a typed `OwnerClosed`; `fork` is refused the same way; a new iterator ends immediately.                                                                            | unit                                              |
| I6  | Close interrupts in-flight `run` calls; they reject with a typed interruption error, never hang.                                                                                                   | unit + timing bound                               |
| I7  | Abort ↔ interrupt: aborting `run`'s signal interrupts the effect; interrupting a `fromPromise` effect aborts its signal.                                                                           | both directions                                   |
| I8  | `iterate`: `break` interrupts upstream within a bounded time; no value after `return()`; a stream failure throws once from `next()`.                                                               | property test                                     |
| I9  | `readable`: `cancel()` interrupts upstream; nothing is pulled ahead of demand (backpressure).                                                                                                      | unit with a counting source                       |
| I10 | No unhandled rejections or uncaught defects anywhere in the kit, including failures during close.                                                                                                  | a process-level hook that fails the test run      |
| I11 | A child owner (`parent`) inherits the parent's context; closing the parent closes the child; closing the child detaches it from the parent.                                                        | property test                                     |

## How it's proven

- **Model-based property tests** (fast-check, a new dev dependency): generate random sequences of `run`, `fork`, `iterate` (with early `break`), `readable` (with `cancel`), aborts and `close` calls, including concurrent ones; run them against the kit and against a tiny reference model; assert I1–I11 after every step. This is the closest practical thing to a proof: the invariants are checked over thousands of generated interleavings, not a handful of examples, and failures shrink to a minimal reproduction.
- **Type tests** (`expectTypeOf`): typed errors surface as their types at the Promise edge where the type system can carry them; `Owner` methods reject misuse at compile time.
- **Leak checks:** each test ends by asserting no fibers alive, no timers pending, no listeners left on signals.

## Where it lives

`@agentick/utils` (it already depends on `effect`, is browser-safe, and every package depends on it), as a `crossings` module. The client needs it as much as the server.

## Environment

`Symbol.asyncDispose` is available in Node ≥ 20 (the repo's minimum); `AsyncDisposableStack` is native only from Node 24, so the kit does not use it.

## Not in scope

The node model (parent edges, registries, `interceptorParent`'s replacement) and migrating the ~190 call sites. The kit is proven first; migration is a separate, reviewed plan that uses it.

## Questions for Ryan

1. Does the `Owner` surface (run, fork, iterate, readable, close) cover what you want, or is something missing?
2. After close, should `fork` throw or silently drop? (Proposed: throw, same as `run`.)
3. OK to add fast-check as a dev dependency for property tests?
