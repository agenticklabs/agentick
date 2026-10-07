# ADR 103 — The queue is a surface: said-but-unheard messages as a session channel

**Status:** DRAFT 2026-08-22 (Fable, with Ryan)
**Depends on:** ADR 53 (steer queue + tick boundaries, offsets-not-tiers), ADR 101 (status channel — the projection precedent), ADR 102 (attachment is authorization — where a session channel lives), the elicitation channel (`session:channel:elicitation`) as the structural blueprint.
**Resolves:** `TODO(client-queue-read)` in `packages/session/src/harness.ts` (~L917), including the product question it deferred.
**Related:** nx-knowify `k-assistant-v3/README.md` §"Plan of record: concurrent executions and row liveness" (the consumer this unblocks), `SteerWithStructuredOutputError` (the steer/structured guard this design inherits).

## Problem

The session holds two pens of messages the user has said but the model has
not read, and both are server-private:

- the **`onBusy: "queue"` deferral** — a send that awaits `whenQuiescent()`
  (harness ~L2969) and then runs as its own execution;
- the **per-execution STEER queue** (ADR 53 §5, `_steerQueue` ~L935) — a
  `send({ onBusy: "steer" })` that joins the running execution, drained at
  the next tick boundary (`drainSteerQueueFx`, ~L1996).

No client can list either, cancel an entry, move a message between them, or
edit one. The first real consumer hit every consequence at once (documented
in the harness TODO and in knowify's v3 plan-of-record): the assistant's
queued-messages bar had nothing to read after its client-side queue was
correctly deleted; a send racing a running turn had to render _something_,
so it rendered lies (an optimistic transcript row the model had not seen, an
orphaned fold, a settled-looking answer that was still streaming); and a
burst of N messages burned N executions and produced N answers where the
user wanted one turn that read all N.

The TODO deferred one product question: whether the client-visible queue is
the per-execution pen, the session-wide pen, or both. Field experience
answered it — the user's mental model is "**things I've said that the model
hasn't heard yet**," and both pens are that. What differs is _when_ each
entry will be heard, which is information, not a reason for two surfaces.

## Design

### 1. One channel, two stages

`session:channel:queue` — cloned structurally from the elicitation channel:
snapshot on subscribe, deltas after, item handles client-side, gateway
routing and grants identical in shape, attached at the session's bus node
per ADR 102 (no filtering, no principal stamps — attachment IS the scope).

Every entry the server has accepted but not yet fed to the model appears,
stamped with its stage:

- `stage: "next-execution"` — the `onBusy: "queue"` pen. Runs when the
  session quiesces.
- `stage: "next-tick"` — the steer pen, carrying its `executionId`. Lands at
  the next tick boundary of the execution it joined.

A steered message is _briefly_ queued too (between the send and the tick
boundary), and the channel says so honestly instead of pretending a steer
is instantaneous.

### 2. The item

```ts
interface QueuedMessage {
  readonly queueId: string; // server-assigned
  readonly clientId?: string; // caller's reconciliation key, verbatim
  readonly messages: readonly SendMessageInput[];
  readonly stage: "next-execution" | "next-tick";
  readonly executionId?: string; // present iff stage is "next-tick"
  readonly enqueuedAt: number;
  readonly origin?: string; // client name, for multi-client displays
  readonly revision: number; // bumped by update — see §4
}
```

Order within a stage is enqueue order, and the drain honors it.

### 3. Verbs

Three, completing the set of things one can honestly do to a said-but-unheard
message (list/subscribe being the channel itself):

- **`session:dequeue`** (the TODO's cancel) — remove an entry. Legal for
  either stage **until consumed** (drain for next-execution, tick boundary
  for next-tick).
- **`session:promote_queued`** — atomically move a next-execution entry into
  the running execution's steer pen. If the execution ends first, promote
  degrades to "drain now" — the same degrade an idle-session steer already
  has. A structured-output entry refuses promotion for the same reason
  `SteerWithStructuredOutputError` exists: a steer has no final turn to shape.
- **`session:update_queued`** — replace an entry's `messages` in place,
  preserving `queueId`, position, and `clientId`. Same until-consumed rule.
  Withdraw-then-resend is not a substitute: it loses queue position, the
  two-step races the drain (the edited message can fire alone, out of its
  batch's order), and a crash between the steps loses the message.

All three are atomic against the consumption boundaries — the pens already
serialize at exactly those points, so this is a lock the harness effectively
holds today. `update` carries the expected `revision` and fails on mismatch:
the channel is multi-client by construction, and editing (unlike an
elicitation response) does not consume the item, so last-write-wins would
silently clobber a concurrent editor. An update or promote that loses the
consumption race fails with "already consumed," which a client renders as
"that one already went out" — the truth — rather than pretending it landed.

### 4. Coalesced drain — the one semantic change

Today each queued send becomes its own execution. Under this ADR, **a drain
takes the entire next-execution pen as ONE execution**: the entries'
`messages` concatenated in queue order into a single send. One turn, one
answer, for a burst — which is what the burst meant.

Exceptions and mechanics:

- A **structured** entry (`responseFormat`/`output`) drains **alone** — it
  needs a final turn of its own, consistent with the existing
  steer/structured rule. A pen of `[plain, plain, structured, plain]`
  drains as `[plain, plain]`, `[structured]`, `[plain]`: order preserved,
  coalescing broken only where structure demands it.
- Each original send's **handle** resolves against the shared execution.
  Every handle must get its **own event subscription** — the
  `MultiplexedStream` single-buffer caveat means two consumers of one stream
  split frames, so fan-out happens at subscription creation, not by sharing
  a stream.

### 5. Client handle

`session.queue`, mirroring `session.elicitations`: `list()` / `get(id)` /
`subscribe(cb)` (and the async-iterable reading the channel pattern already
affords), plus per-item `withdraw()`, `promote()`, `update(messages,
revision)`. No new client concepts — an adopter who has rendered asks can
render the queue by analogy in an afternoon.

### 6. The timeline is untouched

No new entry kinds. A promoted/steered message commits at its tick boundary
with the running `executionId` (the existing drain site, harness ~L1996),
and **its commit position IS the join-point marker** — the transcript fold
renders "where this message entered the model's context" from ordering
alone. The queue channel is a projection of pen state, not timeline state;
per ADR 53 there is no pending _tier_, and this ADR does not reintroduce
one — pens remain in-memory harness state, now observable.

## What the consumer does with it (the proof it fits)

knowify's v3 panel: the composer always sends `onBusy: "queue"` — idle
sessions drain instantly, so nothing changes for the common case. Mid-
execution, the message appears in the queued-messages bar (bound to
`session.queue` exactly as asks bind to elicitations) with edit, withdraw,
and **Send now** (= promote). The transcript only ever contains messages
the model has heard or is hearing this tick; the optimistic-row lies, the
orphaned folds, and the N-answers burst all become unrepresentable rather
than merely fixed.

## Migration

1. **Channel, read-only** — publish both pens on `session:channel:queue`;
   client handle `list/subscribe`. No behavior change; the bar renders truth.
2. **Verbs** — `dequeue`, `update_queued`, `promote_queued`, with the
   consumption-atomicity and revision rules above.
3. **Coalesced drain** — the behavior change, last, once the surface makes
   it observable. Programmatic callers that relied on send-per-execution
   granularity keep it via structured sends or explicit sequencing; if a
   real caller surfaces that needs serial-plain drains, a per-send
   `queue: "serial"` escape can be added without touching the channel.
4. Client: `@knowify/ernesto-client` queue handle + v3 bar wiring.

## Open questions (non-blocking)

- **Durability.** Pens are in-memory; a server death loses queued messages.
  Acceptable for v1 (a queued message is younger than a crash-window), but
  journaling the next-execution pen pairs naturally with the restart-orphan
  work (a rehydrated session writing aborted boundaries could also restore
  its pen). Deferred, not decided.
- **Coalesce default.** §4 makes coalescing the default with no opt-out
  until a caller needs one. If review disagrees, the escape hatch is a
  per-send option, not a channel change.
- **Cross-client promote authority.** Any subscriber with the grant can
  promote/withdraw another window's message. Fine for one user's windows;
  arena/room semantics (ADR 102) may want per-origin restrictions later.

## Review notes (2026-09-08, Fable)

Read against the current tree and the knowify client fold. The design holds;
four pushes, none blocking.

- **Coalesced drain default (§4) reaches past the chat panel.** A burst from
  a person is one turn. Two inbounds from a connector (SMS, email) may not
  be, and the sender of the second gets a reply shaped by the first. The
  per-send `queue: "serial"` escape named in Migration §3 should land WITH
  the behavior change, not wait for a caller to be surprised by it.
- **Durability belongs with execution resume.** A rehydrated session that
  writes aborted boundaries for orphaned executions is the same site that
  would restore a journaled next-execution pen. Landing the two separately
  means reconciling them later; the pen should ride the resume work.
- **Steer flicker.** A `next-tick` entry lives for milliseconds between the
  send and the tick boundary, so a bar bound to the channel will blink. A
  minimum display, or a visible "heard" transition, beats suppressing short
  lived entries — suppression reintroduces the small lie the channel exists
  to remove.
- **Cross-client promote authority (open question 3) needs the grant model
  written down before a room exists.** Attachment is the scope (ADR 102), so
  in an arena session one participant can promote or withdraw another's
  message. Per-origin restriction is cheap to add later, but the rule should
  be stated now so the first room does not inherit it by accident.

One consequence worth naming as a win: the knowify client fold
(`@knowify/ernesto-client` `conversation.ts`) carries an optimistic-echo
dedup — the `clientId` supersede logic — only because the transcript must
render messages the model has not seen. Under §6 the transcript holds only
heard messages, and that code is deletable. Migration step 1 (read-only
channel + handle) is enough to make the bar honest before any semantics
change.
