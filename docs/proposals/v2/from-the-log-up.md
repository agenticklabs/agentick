# agentick from the log up: the target

**Status:** TARGET, 2026-12-12. Agreed in direction with Ryan the same day. This is where agentick is going, written once so every step can be measured against it instead of re-deciding the destination. It is not a rewrite plan: `foundations-map.md` orders the steps, and each step strangles the old ground under protocols that stay.

**Draws on:** `substrate-assessment.md`, `kernel-on-ledger.md`, `ledger-adoption-path.md`, `kernel-adoption-plan.md` (uncommitted in `~/Documents/agentick/docs/proposals/v2/`), `tools/kernel/` and its `VERDICT.md`, `packages/ledger/` and its `DESIGN.md`, `docs/site/specs/waiting-requests.md`, `asks-and-dispatch.md` and `execution-model.md`, ADR 109.

## The thesis

agentick is a durable base for software that acts over time: agents first, and anything else that waits, retries, asks, sleeps or spawns. At its centre is a **log** of streams, **actors** that own streams, and **pure functions** over what the streams say. Durability is not a feature added to an agent loop. It falls out of the ground, and durable workflows fall out with it: an agent execution is a workflow whose steps include model turns.

## 1. The ground: streams in a ledger

Everything that must survive a process is an append to a stream, conditional on what the writer believes the stream holds. State is a fold over a stream. A position, once written, holds.

- A session has streams: its inbox, its timeline, and one per execution.
- Delivery, memo and activation are facts in streams, never positions in a process. Today all three live in memory (`LocalInbox.handlers`, `MemoryJournal`, `AppHarness.registry`); `substrate-assessment.md` traces every structural complaint to them.
- Safety lives in storage (the fence at the stream head). Liveness lives outside it (leases, schedulers, wake-ups), where a mistake wastes work but never corrupts state.

**Built:** `@agentick/ledger` (contract, engine, memory and SQLite stores, `/streams` with events, folds, deciders, snapshots and projections, TLA+ models) and `@agentick/journal-ledger`. **Next:** the Postgres store.

## 2. Actors: a session owns its streams

A session is a virtual actor. A caller never creates or destroys it.

- Any message addressed to it activates it from its streams; an idle one passivates.
- One writer at a time, enforced by the fence at the stream head. A lease only says who should try; the TLC run in `kernel-on-ledger.md` showed a lease compared alone double-runs an effect.
- Location is a routing decision by id, so distribution is a deployment choice: one process, or many over one ledger.
- Sub-agents are sessions with a parent. A task is an actor too.

## 3. Executions: step machines over their own stream

An execution is a sequence of steps, each with a deterministic id: `assistant:<exec>:<tick>`, `tool_result:<exec>:<tick>:<callId>`, `ask:<tick>:<callId>:<n>`, `sleep:…`, a child's id for a spawn.

- **The memo is the stream.** Re-driving after a crash, answering a parked ask and waking from a sleep are one operation: run again, and every completed step returns its recorded result.
- **Waiting is never a fiber.** A wait is a record; a fiber held while waiting is an optimisation for an answer that comes quickly (the kernel's linger).
- **Model turns are recorded, never replayed** (ADR 109). A step that ran but has no recorded end follows the orphan rule from MCP hints: re-run if read-only or idempotent, otherwise a synthetic interrupted result.
- **The verbs:** `step`, `wait` (an outside party resolves it), `sleep` (the clock does), `spawn` (a child execution, waited on through its end). A durable workflow is an execution that uses these without a model.

## 4. The wire: two verbs and a vocabulary

- **Append** a command to a stream's inbox, and **read** a stream from a cursor. Subscription, snapshot and reconnect are all reading from a cursor, so there is nothing separate to keep in step with the state.
- Commands and events are a typed vocabulary declared by plugins (below), not a method per concern.
- Any node serves any request, so the wire is stateless by construction. MCP's stateless shape (input requests, sealed `requestState`) and AG-UI are projections of the same streams. The durable request substrate already stores answers in the MCP shape (`PendingRequestRecord.responses`).

## 5. Plugins: one shape, four contributions

A plugin is a value, composed, never a subclass. It contributes:

1. **Event types and folds:** the state it owns.
2. **Commands:** handlers that read folds and append. Tool dispatch, confirmation, elicitation, tasks, client-run tools and code mode are plugins over the same step and wait primitives. Today they are one concept implemented four ways (`asks-and-dispatch.md` §6).
3. **Policies:** guards and transforms on commands, the plane ADR 80 and 83 already built.
4. **Projections:** of state into the model's context, into the wire, into a UI.

Configurability and extensibility live here. A default is a plugin, and a developer replaces it the same way they add one: where suspended code state is stored, how long an ask lingers, what makes a tool re-run safe, how open asks appear to the model.

## 6. The compiler: a pure function from folds to the model's input

- Components read state and emit intents. They never hold state, so any of them can be dropped and rebuilt without loss.
- Tracked reads make re-render incremental. The size of a context is measured on the rendered output before it is sent.
- Renderers are adapters written once each (React, Solid, Angular, effect/ui), not runtimes to bridge. The kernel's compiler already has this shape (`agent((ctx) => IR)`).

## 7. One runtime, internal

One structured-concurrency runtime owns every lifecycle: Effect, or the kernel's six verbs. Whichever it is stays inside. The public surface is plain data, async functions and async iterables, so adapters, plugins and other languages never see it. The interim rule from `substrate-assessment.md` holds until then: no new Effect-typed public surface.

## 8. The spec is data

Schemas generate the TypeScript types, the validators and other languages' bindings. Conformance suites stay the definition of done for every port: stores, engines, adapters, transports.

## What survives

The model adapters; the spec's vocabulary; the compiler's core idea; the command and hook plane; tool definitions and their annotations; MCP alignment; the conformance suites; the kernel's ask and step model; the ledger. Most of agentick's value is in this list.

## What goes

| today                                                                                            | replaced by                                                 |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `LocalInbox`, refusing an address that is not live                                               | the session's inbox stream, held until activation           |
| `MemoryJournal` as the memo                                                                      | the execution's stream (`journal-ledger` first)             |
| `AppHarness.registry` as the owner of a session                                                  | the fence at the stream head; the registry stays as a cache |
| `_steerQueue`, `_handleReservation`, `_loopDone`, `_settled`                                     | folds of the inbox and execution streams                    |
| a fiber per wait, and four answer paths                                                          | one wait record, one answer verb                            |
| the durable pending-request layer nobody calls                                                   | the ask record on the timeline                              |
| a wire method and a snapshot per concern                                                         | append and read-from-cursor over typed streams              |
| `BaseHarness` as identity, slots, dispatch, request/response, telemetry and interception at once | identity and dispatch, with the rest composed               |
| session state in component hooks                                                                 | state in folds; components read and emit                    |

## How to use this

Every step in `foundations-map.md` names the invariant it establishes. A change that moves state, waiting or ownership into a process position is moving away from here, and should say why. A change that moves one of them into a stream is moving toward it.

## Open

- **Which runtime is the internal one:** Effect v4 or the kernel's verbs. Decide when the ground has moved and nothing outside the kernel owns a lifecycle.
- **The timeline's stream:** its own (written after the fact, as now) or a projection over execution streams.
- **The scheduler's job store:** for `sleep` and ask deadlines.
- **Where the drafts live.** The four uncommitted drafts this rests on should be committed beside it.
