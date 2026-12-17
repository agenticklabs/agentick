/**
 * Subscription scope — the wire-side discriminator identifying which
 * server-side resource a subscription targets.
 *
 * Distinct from `EventScope` (which appears ON every event envelope to
 * record the runtime coordinates the event originated from).
 * `SubscriptionScope` selects which scope's events to receive.
 */

/**
 * Which server-side resource a subscription observes. The kind names the SHAPE
 * of what you watch, which is why the living-subtree case is its own kind
 * rather than a flag on `session`: it is enumerable on the wire, and a client
 * reading back its own subscriptions can tell the two apart.
 *
 * - `session` — one session's own events. Nothing a sub-agent it spawned emits
 *   appears here; a channel event is scoped to the session that emitted it.
 * - `session-tree` — that session AND its live spawn subtree. The rung for
 *   watching work that outlives a turn: detached tasks and cross-turn
 *   sub-agents have no turn stream to ride, so a client attached to the root
 *   sees their channels here or nowhere.
 * - `principal` — every session one principal owns, across apps: the stream a
 *   client folds a view of ALL its sessions from (which are running, what
 *   changed since it last looked), picking the events it needs with the query.
 *   Without an `id` it is the caller's own, resolved by the gateway from the
 *   caller's identity, so a client needs to know nothing of how principals are
 *   spelled. With one, it is admitted only when that principal's scope node lies
 *   within the caller's attachable nodes, which by default means only their own.
 *
 * The turn-scoped twin of `session-tree` is `session/send`'s `fanIn`, which
 * widens ONE turn's progress stream to that turn's descendants. Interiors of a
 * turn vs. a living subtree — different questions, different lifetimes.
 */
export type SubscriptionScope =
  | { readonly kind: "gateway" }
  | { readonly kind: "app"; readonly id: string }
  | { readonly kind: "session"; readonly id: string }
  | { readonly kind: "session-tree"; readonly id: string }
  | { readonly kind: "principal"; readonly id?: string };

export function isGatewayScope(s: SubscriptionScope): s is { kind: "gateway" } {
  return s.kind === "gateway";
}

export function isAppScope(s: SubscriptionScope): s is { kind: "app"; id: string } {
  return s.kind === "app";
}

export function isSessionScope(s: SubscriptionScope): s is { kind: "session"; id: string } {
  return s.kind === "session";
}

export function isSessionTreeScope(
  s: SubscriptionScope,
): s is { kind: "session-tree"; id: string } {
  return s.kind === "session-tree";
}

export function isPrincipalScope(s: SubscriptionScope): s is { kind: "principal"; id?: string } {
  return s.kind === "principal";
}
