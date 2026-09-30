# Architecture: Effect inside, refs outside

Status: EXPLORATORY (Ryan, 2026-09-30). Not decided. The refs half is open: code (handlers, interceptors, runtime `use`/`guard`/`hook`) can't be sent as messages, so "the app ref is the client" holds for messages only. Work proceeds on the crossings library and internal crossings only. Other designs hang from it: `crossings-design.md`, `operation-context.md`, `system-model.md`, `lifetime-scope.md`.

## Decision

1. **The system is pure Effect inside.** Framework code composes Effects (`yield* harness.fx.verb(...)`) and never crosses into Promises to call itself.
2. **Outside, adopters hold refs.** `createApp(...)` returns an app ref: a client that talks to the app by message passing. Sessions are reached as session refs from it. The same ref interface works whether the app is in-process or behind a gateway (location transparency).
3. **Adopter code that runs inside** (tool handlers, agent components, guards, observers, hooks, task bodies) is accepted in either form: a plain async function or an Effect.
4. **The crossings kit serves exactly these boundaries:** the ref edge and adopter callbacks. Nothing else crosses.

## Why

- **Most crossings are internal.** About 190 production sites turn an Effect into a Promise (`runHarnessProtocol` 72, `Effect.runPromise` 44, `Effect.runFork` 41, `Effect.runSync` 19, `runDetached` 17), almost all inside harness code calling other harnesses. Adopters never see them; they are the framework translating to itself, each on Effect's default runtime.
- **The facade pattern invites it.** Every harness is a `HarnessEdge<F>` (`spec/src/protocol/promise-view.ts:97`): the Effect-canonical `.fx` plus Promise methods that are `runPromise` of the same operation. Internal code "quietly lands on the facade" (that file's own words), and the facade runs on the wrong runtime. B-32 (lost spans), the tick-less knob writes documented in that file, orphaned background work and half-working cancellation all come from this.
- **Refs are the actor model's edge.** Clients hold addresses and send messages; the system owns its processes. Everything crossing a ref is a message with an envelope, so identity and causality travel with it (the operation-context design) instead of being reconstructed per call site.

## The shape

### Inside

- Harness protocols expose `.fx` to the framework. The Promise views stop being part of internal types; a lint rule forbids calling them (and raw `Effect.run*`) from framework code.
- Internal crossings are deleted, not wrapped: `runPromise(harness.x())` inside an Effect becomes `yield* harness.fx.x()`.

### Outside: refs

```ts
await using app = await createApp(<Agent />, { model });   // AppRef
const session = await app.session("s1");                   // SessionRef
const run = await session.send("Hello");                   // execution handle: Promise, iterator, stream
await session.state.set("plan", "Pro");                    // a message to the session
```

- Every method is a message to the owning node (through the inbox), so host doors (`session.tools.dispatch`, `state.set`, …) are ordinary messages with envelopes: same runtime, same tracing, same guards as everything else. The B-32 class disappears structurally.
- The in-process ref and the remote client are one implementation over two transports: in-process delivers messages directly (no serialization), remote over the wire. `@agentick/client-core`'s handles already have most of these verbs; the ref interface converges with them.
- Reads that are synchronous today (views such as `session.timeline.list()`) come from a local mirror kept current by subscription, the way the client's handles already work.

### Adopter code inside

```ts
// plain: cancellation, cleanup, context and capabilities, no Effect knowledge
handler: async (input, ctx) => { ctx.defer(close); if (ctx.signal.aborted) …; return … }

// Effect: everything, no translation
handler: (input, ctx) => Effect.gen(function* () { … })
```

One crossing, in the kit: a plain handler is wrapped with `fromPromise` (its `ctx.signal` aborts on interruption; `ctx.defer` registers on the operation's scope); an Effect handler runs as is.

## Consequences

- The crossings kit's target shrinks from "wrap ~190 sites" to "delete almost all of them"; it keeps only the ref edge, adopter callbacks, and a shrinking list of internal sites until rewritten.
- Local and remote use share one API and one code path, which also makes host code testable against an in-process app exactly as it will run behind a gateway.
- Refs are actor refs: the node and edge layer (`system-model.md`) supervises what refs address.
- Breaking for adopters: `createApp` returns a ref, not the harness object; host code moves to ref methods. Knowify migration impact to be measured.

## Order of work (each step its own reviewed plan)

1. Finish the crossings kit (the review's fixes, test-first).
2. Internals: the lint rule, then convert internal crossings to `.fx`, package by package, with the leak check on.
3. Refs: design the `AppRef` / `SessionRef` interface by converging with the client handles; in-process transport as direct delivery.
4. Adopter callbacks: the dual form everywhere a callback is accepted.
5. The node and edge layer, supervising what refs address.

## Questions for Ryan

1. Synchronous reads through refs: a local mirror (like the client), or make those reads async?
2. Should the in-process ref literally be the client over the in-process transport (one implementation), or a separate direct implementation with the same interface?
3. Order: refs (step 3) before or after internals (step 2)? Internals first keeps adopter-visible change last.

## Decided and clarified (Ryan, 2026-09-30)

- **No local copies behind refs.** Every read through a ref is an async message (ask/reply); observation is a stream of changes (subscribe), never a hidden mirror presented as the source. A consumer may build its own projection from a stream (the chat store is one), explicitly and owned by the consumer. React is not a reason to keep synchronous reads. Today's client handles that keep mirrors (timeline window, knob snapshots) change to ask + stream.
- **Where refs apply:** from outside the system (host code, clients) and between nodes (app ↔ session, session ↔ spawned session). Within one node, framework code calls its harnesses directly through `.fx`, and adopter code inside uses `ctx`. Each harness already has an inbox address, so a session ref's namespaces (`session.state`, `session.knobs`, …) route messages to them.
- **Ref and client are one thing:** an app ref is the client, scoped to one app, over the in-process transport by default; the same client over a wire transport reaches a remote app. The wire protocol becomes the system's one external API.
- **Order:** internals first, then refs.
