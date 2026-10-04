# Relay — a session as a connector target

**Status: BRIEF** — 2026-10-04; slices 1+2 LANDED `0236813a6` (feat/crossings); slice 3 preconditions verified against knowify master + dev DB 2026-10-04. Phase 3 of knowify `PARTICIPANTS-AND-RELAY.md`;
rows F3/F5/F6 of `identity-axes.md` are NOT prerequisites (see "What this does
not build"). Lands in `@agentick/connector`, no new package.

## Goal

The agent talks to things that are not its owner's chat window: another
session's agent, a Slack thread, a text thread. Two mechanisms are missing and
everything else already exists:

1. **A message can land in a session without running it.** Today
   `ctx.inbound()` always `session.send()`s.
2. **Nothing can refuse a connector a target.** Connectors run at the trusted
   pole; the only gate (`as()`) applies when an ingress identity is present
   and enforces owner-only, which is exactly wrong for a relay (the sender is
   never the target's owner).

## The adopter's view

```ts
import { sessionRelay } from "@agentick/connector";

const relay = sessionRelay({
  authorize: async ({ from, to }) => {
    if (await sessions.samePrincipal(from.sessionId, to)) return { kind: "proceed" };
    if (await participants.has(to, from.actor)) return { kind: "proceed" };
    if (await links.joined(from.sessionId, to)) return { kind: "proceed", visibility: "internal" };
    return { kind: "veto", reason: "no path between these sessions" };
  },
});

createGateway({ connectors: [slack(…), sms(…), relay] });
createApp({ tools: [relay.tool] }); // send_message_to_session
```

The support agent's turn calls `send_message_to_session({ sessionId, message,
wake: true })`. The relay asks `authorize`; on proceed it pushes one inbound
into the target with `source.relay = { fromSessionId, fromActor }` stamped,
acting as the sender. The target runs a turn (`wake: true`) or just records the
message (`wake: false`) — its client sees it either way through the ordinary
`timeline:append` fan-out. The customer agent answers by calling the same tool
back. Nothing auto-routes; no `replyTo`.

A Slack FYI, an email cc, a system notice use the same bit:

```ts
inbound({ messages: note, sessionId, wake: false });
```

## Null hypothesis — why existing facts don't suffice

| existing fact                                       | why it is not enough                                                                                                                                 |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.appendEntry({ entry: { role, content } })` | drops `metadata` and `visibility` — no `source` stamp, no `internal`; it is the loop's `StateApplicator`, not a door                                 |
| `send.onBusy: "queue"`                              | still runs a turn once the session is idle                                                                                                           |
| `InboundMessage.identity` → `as()` door             | authorizes create/send against the OWNER rule (ADR 51 §4.2); a relay's sender ≠ target owner ⇒ always vetoed. The relay needs its own admission seam |
| `speakOnlyForNonOwners` (tool dispatch)             | admits a tool CALL inside a turn; says nothing about whether a message may ENTER a session                                                           |
| `ctx.delegation` (spawn/fork)                       | parent→child only; the target of a relay is a sibling the sender did not create                                                                      |
| `session/send` on the wire                          | a client verb; a tool handler has no wire client and the owner rule applies                                                                          |

## Slice 1 — `wake` on the inbound (`@agentick/connector`, spec)

```ts
// packages/spec/src/data/connector.ts
interface InboundMessage {
  /** `false`: record the messages, run no turn. Default `true`. */
  readonly wake?: boolean;
}
// packages/spec/src/protocol/session-harness.ts
interface AppendEntryInput {
  readonly sessionId: string;
  readonly entry: SendMessageInput; // was { role, content } — additive widening
}
```

`appendEntryBody` routes through `appendInputMessageFx(input.entry)` so
`metadata` / `visibility` / `id` survive exactly as a `send` input's do (no
`executionId` — nothing opened a turn). `routeInbound` with `wake: false`
resolves the session as today and calls `appendEntry` per message instead of
`send`; `spec.stream`/`deliver` do not fire (no turn). Ephemeral + `wake:
false` is a spec error at `inbound` time (nothing to append to).

Tests (`packages/connector/src/__tests__/wake.spec.ts`, real `createGateway`

- `FakeLanguageModelExecutor`):

* `wake: false` appends the message with its `source` and `visibility`, runs no
  execution (`loop:command:run-execution` never fires), `deliver` not called.
* `wake: false` on an unopened session id opens it through `plan.sessionInit`
  then appends.
* `wake: false` + `ephemeral` rejects at `inbound`.
* `appendEntry` keeps `metadata`/`visibility` (session spec, alongside the
  existing applicator tests).

Budget: ≤ 60 LOC production.

## Slice 2 — `sessionRelay` (`@agentick/connector`)

```ts
export interface RelayRequest {
  readonly from: { readonly sessionId: string; readonly principal: string; readonly actor: string };
  readonly to: string;
  readonly message: string;
  readonly wake: boolean; // the sender's hint
}
export type RelayVerdict =
  | { readonly kind: "veto"; readonly reason?: string }
  | { readonly kind: "proceed"; readonly wake?: boolean; readonly visibility?: EntryVisibility };

export interface SessionRelayOptions {
  readonly authorize: (req: RelayRequest) => RelayVerdict | Promise<RelayVerdict>;
  readonly name?: string; // default "relay"
}
export interface SessionRelay extends ConnectorSpec {
  readonly tool: ToolDefinition; // send_message_to_session
}
export function sessionRelay(options: SessionRelayOptions): SessionRelay;
```

- `start(ctx)` captures `ctx.inbound`; the tool handler throws
  `relay "<name>" is not started` before that (the gateway has not `listen()`ed).
- `authorize` is REQUIRED — omit it and construction throws. No default
  policy; the verdict shapes delivery (`wake`, `visibility` override the
  sender's hint). Same proceed/veto vocabulary as `ToolDispatchPolicy`.
- Self-send (`from.sessionId === to`) is vetoed before `authorize` runs.
- Proceed ⇒ `inbound({ sessionId: to, wake, messages: [{ role: "user",
content, visibility, metadata: { source: { relay: { fromSessionId,
fromActor } } } }], send: { identity: { principal: from.actor } } })`.
  `send.identity` (not top-level `identity`) so the target's turn ACTS AS the
  sender on the trusted pole — the relay's `authorize` is the admission, not
  the `as()` door.
- Veto ⇒ the tool returns an `isError` envelope with the reason; the model
  explains and adapts (same posture as a dispatch veto).
- `MessageSource` gains `relay?: { fromSessionId; fromActor }` via the global
  augmentation in this package's `augment.ts` (`export {}` present).
- Target must be in the connector's app (`spec.app` / the sole app) — the
  connectors harness has no cross-app session lookup; `TODO(relay-cross-app)`
  at the resolve site pointing at `gateway.appForSession`.

Tests (`__tests__/relay.spec.ts`, real gateway, two sessions):

- veto by default: an `authorize` that always vetoes ⇒ target unchanged,
  tool result `isError`, reason surfaced.
- proceed + `wake: true` ⇒ target runs one execution whose `actor` is the
  sender's; the appended user entry carries `source.relay` and the verdict's
  `visibility`.
- proceed + `wake: false` ⇒ entry appended, no execution.
- self-send vetoed without calling `authorize` (spy on it).
- `authorize` receives `from.actor` = the sending turn's actor when the
  sending turn itself was started with `identity` (staff reply ⇒ relay).
- symmetric reply: target's agent calls the tool back; the original session
  receives it (no `replyTo`, no routing table).
- construction without `authorize` throws; tool before `start` throws.

Budget: ≤ 150 LOC production + README section "Session to session" + `augment.ts`.

## Slice 3 — knowify (after publish)

Consumer only; the Knowify design is already in `PARTICIPANTS-AND-RELAY.md`:

- `authorize` = the three-clause messaging rule over `sessions.principal`,
  `session_participants`, `session_links` (both directions, customer-side read
  scoped to the customer tenant via `target_tenant_id`). One test per clause +
  default deny. A target id with no row matches no clause ⇒ veto, which also
  closes the create-or-resume trap (an unknown id would open a session).
- `toolExecutor.dispatchPolicy` admitting `send_message_to_session` for a
  participant actor. Knowify sets no policy today, so every non-owner turn is
  speak-only — including the relayed turn in the target, whose actor is the
  sender. Without this the reply back is vetoed.
- Phase 2 (support-thread session for feedback) rides on it: the Slack
  connector binds the thread to a NEW session owned by the admin tenant's
  apibot (passed as `identity`; the trusted-pole fallback is the connection's
  principal, then the store's `defaultScope`); the relayed message into the
  customer session is `internal`.
- Timeline renders `source.relay` as a message tag with `from`.

### Identity — the model, and what is true in the code (verified 2026-10-04)

Six facts, each written once, everything else a query:

| fact           | canonical name                                        | home                                              | status                                                                                                                                                           |
| -------------- | ----------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| owner          | resource owner (DAC)                                  | `sessions.principal`, set once at `createSession` | one writer: `user_id`/`tenant_id` and the owner participant row DERIVE from it (`knowify-session-store.ts:174,287`); 0/60 dev rows disagree                      |
| participant    | role assignment (RBAC)                                | `session_participants(actor, role, via, …)`       | written only by the registrar (owner, agent) and the Slack reply (`member`); SMS and relay write none; 57/60 dev sessions have NO owner row (backfill never ran) |
| entity + ids   | Party + identifiers; linking = identity proofing      | `actors`, `identities(verified_at, consent)`      | `PartiesService.resolve(uri)` exists, tested, NOT wired in `module.ts`; Slack uses `ActorsRepository.resolveIdentity` — a second lookup                          |
| authentication | boundary assertion (federation); channel = possession | connector host adapter → `IngressIdentity`        | SMS: comms `user_id` → minted kauth; Slack: profile email → one admin-tenant user; registry `verify: reply\|oauth\|trusted` is the assurance level               |
| actor          | delegation `sub`/`act` (RFC 8693)                     | `EventScope.actor`, `executions.actor`            | built (F1/F2/F7); 0/289 dev executions carry one — unexercised                                                                                                   |
| author         | attribution (PROV `wasAttributedTo`)                  | `metadata.author` per entry                       | NOT built (identity-axes F3); entries carry only `executionId` + `source`                                                                                        |

Preconditions for slice 3, in the order they bite:

1. **Owner projection.** Run the participant backfill; backfill the 4 legacy
   `NULL` principals; one test: every session has exactly one owner row and it
   equals `principal`.
2. **One directory.** Wire `PartiesService`; the Slack resolver becomes a
   provisioner behind `resolve(uri)`; delete `resolveIdentity`'s second path.
3. **Join at the enforcement point.** Every connector host adapter calls
   `parties.join(session, actor, role, via)` on inbound — SMS `member`, relay
   `member` / `counterparty` — never inside the connector lib.
4. **F3 author stamp (agentick).** Stamp `metadata.author` = the turn's actor
   (or the inbound's identity) on every appended entry, before any session
   holds two humans. Small; same discipline as slices 1–2.

Found while verifying, unrelated to the relay: two knowify migrations share
timestamp `1788200000000` (`ExecutionPrincipalAndGrantActor…`,
`StoredObjectsDocumentSnapshotIndex…`); TypeORM orders by that number, so their
relative order is file-enumeration luck. Rename one before a dependent migration
lands.

## What this does not build (and why it can wait)

- **F6 `authorizeSessionOp`** — the general per-operation session guard on
  wire verbs and connector targeting. The relay's `authorize` is that seam
  landing in-process for ONE verb. When F6 exists the relay delegates to it;
  the adopter-facing `authorize` shape is the same call.
- **F3 author stamp** — `source.relay.fromActor` carries the fact until
  `metadata.author` lands for every entry.
- **Hop budget / resonance control** — `authorize` sees `from` and `to` on
  every hop; two agents ping-ponging is an app policy (count hops in
  `source.relay`, veto past N). Not framework opinion.
- **Ask-and-wait across sessions** — the elicitation seam's durable
  suspension, not the relay's job.
- **Arena rooms** — unchanged: a room is a loop-less session every
  participant reaches through a connector; the relay IS the agent↔agent
  bridge that arena §4b assumed.

## Dispatch

One Opus agent, `@agentick/connector` + the two spec touch points + the
`appendEntryBody` line in `@agentick/session`; test-first per slice; root
`npx vitest run packages/connector packages/session packages/spec`; workspace
typecheck before reporting. Commits mine, by pathspec.
