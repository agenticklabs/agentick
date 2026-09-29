# One scope per owner

Status: for Ryan's decision, 2026-09-29. No code until approved. Written from the code at `7b2e66d0b`.

## The bugs are one bug

Each of these is a resource acquired while building an owner (gateway, app, session) whose release isn't tied to that owner:

| Bug                        | Acquired                                  | Missing release                                                                                                                                            |
| -------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| failed-create leak (fixed) | extensions, inbox addresses               | on a failed session create                                                                                                                                 |
| B-35 (fixed)               | credential namespaces                     | on a failed registration (own rollback in `registerAll`)                                                                                                   |
| B-41 (fixed)               | the session's bus / inbox / journal       | resolved in three places that disagreed                                                                                                                    |
| B-42 (fixed)               | namespaces in the gateway's registry      | on app close (`unregisterOwnedCredentials`)                                                                                                                |
| B-43                       | everything an app builds                  | on a failed app construction: `gateway.createApp` awaits `app.appReady` (`gateway/src/harness.ts:1545`); if it rejects, the half-built app is never closed |
| B-45                       | the standalone app's `CredentialsHarness` | never closed                                                                                                                                               |
| B-46                       | the app's entry in the gateway's `_apps`  | never removed when the app closes itself (`_apps` is only cleared in gateway close, `:1817`)                                                               |

## What exists

- **`BaseHarness` already has a scope, for close only.** `onClose(h)` pushes onto `closeHandlers`; `close()` runs the owner's `teardown()`, detaches the inbox, then pops handlers LIFO, best effort, idempotent (`runtime/src/substrate/base-harness.ts:2393–2510`). Substrate factories register on it through a shell (`:1148–1204`).
- **Session creation has a second, parallel scope for failure only.** `createSessionBody` threads a `claimed: unknown[]` list through `buildSession` (9 hand-written `claimed.push(…)` at `app/src/harness.ts:2790–3230`) and closes it LIFO if the build throws (`:2615`). The list exists because the sub-harnesses are built before the `SessionHarness` whose `onClose` could own them.
- **Ad-hoc per-resource lifetimes:** `releaseExtensions`, `registerAll`'s own rollback, `unregisterOwnedCredentials`, `openEventIterators`, the node lease, `resolveSessionSubstrate`'s release.
- **App construction has no failure scope at all**, and the gateway holds apps in `_apps` with no link from the app back.

Every fixed bug patched the gap between two of these, and every open bug is a gap nobody patched yet.

## The design

```ts
// runtime: a plain, promise-based scope (no Effect needed at the call sites)
const scope = createScope({ parent }); // parent: the owner's owner, optional

scope.acquire(resource, release); // registers release at acquisition time
scope.defer(fn); // same, for a bare cleanup
await scope.run(async () => build()); // if build throws, scope.close() runs, then rethrows
await scope.close(); // LIFO, idempotent, best effort, errors collected
scope.substrate; // { bus, inbox, journal } resolved once for this owner
```

1. **One scope per owner** (gateway, app, session). It exists before anything is built, so there's no "claimed" list: every acquisition registers its release on the scope at the moment it's acquired.
2. **Construction runs inside `scope.run`.** A failed build closes the scope, so rollback is automatic. That fixes B-43 and replaces `claimed`.
3. **The harness adopts its scope.** `BaseHarness`'s `closeHandlers` becomes the scope; `close()` is `teardown()` then `scope.close()`. `onClose(h)` stays as `scope.defer(h)`, so existing factories keep working.
4. **Children register with their parent's scope.** Registering an app with a gateway is `gatewayScope.acquire(app, () => apps.delete(id))` plus `appScope.defer(() => apps.delete(id))`, so the entry goes whichever closes first. That fixes B-46. The same shape covers the credential namespaces (B-42, reexpressed) and the standalone registry (B-45: `appScope.acquire(registry, close)`).
5. **The scope carries the resolved substrate** (B-41 reexpressed): resolved once when the scope is created, read by everything built in it.

This is Effect's `Scope` / `acquireRelease` semantics, but kept promise-based so harness constructors and the app/session build code don't have to become Effects. A version built on Effect's `Scope` underneath is an implementation choice to check, not a design change.

## What it changes

- **Deleted:** `claimed`, `releaseExtensions` as a standalone value, `registerAll`'s own rollback, `unregisterOwnedCredentials`, the separate event-iterator set (each becomes an `acquire`).
- **B-43, B-45, B-46** become one or two `acquire` calls each, with tests.
- **B-41, B-42** keep their tests; their code is reexpressed on the scope.
- **Close ordering** becomes "reverse of acquisition", everywhere. Today each mechanism has its own order; any test that depends on a specific cross-mechanism order will show up and needs a decision.

## Inbox propagation (question from B-41)

A scope tree (gateway → app → session) is also the natural place for inbox routing: a session scope's inbox would forward addresses it doesn't own to its parent's, and a parent would route down to child scopes that registered an address. That's the forwarding tree ADR 31's "wraps upstream" meant, and the same shape as the bus hierarchy (ADR 102).

It is **not** needed to fix the lifetime bugs, and nobody uses a per-session inbox today. Options, to decide separately:

- **Delete the per-session inbox override** (tenant isolation moved to scope nodes, ADR 102). Verify nothing in ADR 31's cases still needs it.
- **Build the forwarding tree on the scope tree**, later, when a user needs a private session inbox.
- **Keep it and document** that such a session is off the gateway's wire lane.

## Checks before building

1. `BaseHarness` subclasses with custom close ordering, and tests pinning cross-mechanism order.
2. Whether any code closes a sub-harness outside its owner's close path (double close is safe, since close is idempotent; missed close is the bug class).
3. How `SessionHarness` itself closes its sub-harnesses today, which may be a third mechanism to fold in.
4. The gateway's other per-app registrations (routes, wire extensions, connectors) and whether they leak the same way B-46 does.

## Questions for Ryan

1. Adopt the scope design, replacing the per-resource fixes?
2. Promise-based scope in runtime, or build on Effect's `Scope`?
3. Inbox propagation: delete the per-session inbox, build the tree later, or document?
