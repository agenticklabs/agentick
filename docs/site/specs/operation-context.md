# Operation context across crossings

Status: proposal for Ryan's review, 2026-09-30. Extends `crossings-design.md`; completes ADR 91 ("the ctx spine", still DRAFT). No code until approved.

## Decision this rests on

No ambient context (no `AsyncLocalStorage`). In a message-passing system every hop (inbox, bus, channels, wire, cluster) needs context in the message anyway; an ambient carrier works on some paths and silently not on others. ADR 91 made the same call when v2 dropped v1's ALS. Context is a value, passed explicitly, carried in envelopes.

## What exists

- **The trunk:** `RuntimeContext` (`spec/src/data/runtime-context.ts:88`) extends `EventScope`: the envelope's scope fields are the context. It adds `opId`, `parentOpId`, `op`. Inside Effect it lives in `RuntimeContextRef` (`runtime/src/substrate/runtime-context.ts:38`), a `FiberRef`, with `BoundaryFacetsRef` (`:70`) beside it.
- **Boundary contexts derived from it:** `OperationCtx` and `InterceptorCtx` (both `RuntimeContext & Observability & Ops`, two names for one type), `ToolHandlerCtx`, `TreeHandlerCtx`, built by `deriveContext` (ADR 91).
- **Provided slots receive the caller** since `77f37ba60`: `CtxProvider = (origin: RuntimeContext) => T`, which is how `ctx.channels.publish` from a handler carries its parent.

What's missing is mechanical: every crossing assembles or restores the trunk by hand, differently.

## Design

### 1. The kit carries a context value (generic)

```ts
interface Owner<R, C = never> {
  run<A, E>(effect, options?: { signal?: AbortSignal; context?: C }): Promise<A>;
  runResult<A, E>(effect, options?: { signal?: AbortSignal; context?: C }): Promise<Result<A, E>>;
  fork<A, E>(effect, options?: { context?: C }): void;
  // iterate / readable / acquire / defer / close unchanged
}
createOwner<R, C>(options: { …; carry?: Carry<C> }): Promise<Owner<R, C>>;
fromPromise<A, C>(fn: (signal: AbortSignal, context: C) => Promise<A>, carry: Carry<C>): Effect<A, unknown>;

interface Carry<C> {
  read: Effect<C>;                                  // the current context, inside a fiber
  within: <A, E, R>(context: C, effect: Effect<A, E, R>) => Effect<A, E, R>; // run effect with context restored
}
```

- **Into JavaScript:** `fromPromise` reads the context from the fiber and passes it to the callback as an argument.
- **Back into Effect:** `run(effect, { context })` wraps the effect in `carry.within(context, …)`, so the new fiber starts with the caller's context.
- The kit knows nothing about what `C` contains. Tests use a toy `C`; invariant I11 (new): a value passed through `fromPromise` → callback → `run` arrives unchanged in the inner fiber, across any number of hops and interleavings (model-based, with the scheduler).

### 2. The framework's context and carry

- `C` is the trunk: `RuntimeContext` (identity: owner ids, `opId`, `parentOpId`, `op`, execution / tick, principal, span context from `EventScope`).
- `carry.read` = `FiberRef.get(RuntimeContextRef)`; `carry.within(c, e)` = `Effect.locally(RuntimeContextRef, c)(e)` plus the span parent. One implementation, in runtime, used by every owner.

### 3. The handler ctx is the trunk plus capabilities

Every callback the framework invokes (tool handlers, tree guards and observers, interceptors, hooks, task bodies, resolvers) receives one shape: the trunk's identity fields, the provided slots (`state`, `tools`, `channels`, `elicit`, …) and:

```ts
ctx.defer(release: () => void | Promise<void>): void; // cleanup on the operation's scope
```

Every slot's calls into the framework go through the owner's `run` with the ctx as context, so causality is automatic for everything done via `ctx`. `OperationCtx` / `InterceptorCtx` collapse to one name.

### 4. Envelopes carry the same fields

Anything built from an operation (bus events, inbox messages, channel frames, wire calls, cluster messages) copies the trunk's identity fields into its envelope. Receiving an envelope restores them (`carry.within`). This is the actor-model rule and already mostly true (`EventScope` is the envelope scope); the work is closing the gaps where a site builds an envelope without it.

### 5. The rule we teach

Inside a callback, use `ctx`. A call through a captured `session` or `app` handle is a host call: no parent, a separate trace root. That's documented behavior, not a bug; it's the cost of no ambient magic.

## Proof obligations

- I11 in the kit (above).
- Framework (during migration): for each callback kind, a call made through `ctx` produces a child operation whose `parentOpId` is the callback's operation, including across one inbox hop and one bus hop; a call through a captured handle produces a root. Span trees match.

## Questions for Ryan

1. `Carry` as a generic kit parameter (the kit stays framework-agnostic), or the kit hard-wires `RuntimeContext`?
2. `ctx.defer` on every handler ctx: yes?
3. Ratify ADR 91 as the basis (it's DRAFT), with this note as its mechanical completion?

## Decided (Ryan, 2026-09-30)

- `Carry` is a generic kit parameter; the kit stays framework-agnostic.
- Every handler ctx gets `ctx.defer`.
- ADR 91 is ratified as the basis; this note is its mechanical completion.
