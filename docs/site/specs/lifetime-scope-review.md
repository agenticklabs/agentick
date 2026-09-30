# Review: "One scope per owner" (lifetime-scope.md + the lead's Effect revision)

Reviewer: independent. Read against the tree at `feat/site-launch` (HEAD `e51c47d3e`), Effect `3.22.0` (the version resolved from `packages/runtime`). No source touched.

## Verdict: ADOPT WITH CHANGES

The seam is right: one **unwind scope per owner**, created before anything is built, with every acquisition registering its release at the moment it is acquired. That closes B-43/B-45/B-46 structurally, deletes `claimed` and four other hand-rolled release lists, and, more importantly, gives the _next_ owner-held resource rollback for free.

Three parts of the lead's revision are wrong for this codebase and should not ship as stated:

1. **`Scope.fork` as the owner tree.** Effect's fork cascade calls the child's `close(exit)` _directly_ (fiberRuntime.js:1875), bypassing the child's close verb. In this codebase the verb is load-bearing: `app:command:close-app`, `session:command:close` with its `reason` (`closed` | `evicted` | `shutdown` → `terminalStatus`), `onBeforeSessionClose` hold-for-drain, the shutdown checkpoint (`disposeSession(id, "shutdown")` → `checkpointForShutdown`), bus-only journaling. A forked cascade would page sessions out with no flush and stamp records wrong. Replace with **link scopes** (below): parent→child edges are verb calls, and the child detaches on early close.
2. **Substrate as Effect Context services.** No consumer; every `this.bus` read is a plain field in Promise code; it conflicts with the sync `HarnessShell` factory contract (ADR 31) and with ADR 102's deliberate statement that the ownership tree and the bus tree are _separate_ trees. B-41 is already fixed by resolving once and threading a value. Keep the value; drop the Context idea.
3. **"Close ordering becomes reverse of acquisition, everywhere."** Over-claimed. Both `closeAppBody` and the gateway's `closeBody` have a _quiesce_ phase (`onAppClose` observers, `connectors.stop()`, transports, session flush) that is policy-ordered and semantically pre-unwind. The scope owns the **unwind**; the verb keeps the **quiesce**. Two phases, stated as such.

The rest (finalizer-failure semantics, idempotency, add-after-close, interruption, ADR 27 compatibility) checks out against Effect's actual implementation, with caveats listed under Finding 6.

---

## Findings, ranked by consequence

### F1 — `Scope.fork` cascade bypasses the close verbs (HIGH consequence, HIGH confidence)

Effect 3.22 `ScopeImpl.fork` (fiberRuntime.js:1867-1883):

```js
const fin = (exit) => newScope.close(exit); // parent finalizer = raw child close
this.state.finalizers.set(key, fin);
scopeUnsafeAddFinalizer(newScope, (_) =>
  sync(() => {
    this.state.finalizers.delete(key);
  }),
); // child detaches on early close
```

So the _detach-on-early-close_ claim is true (good), but _parent-close-cascades_ means `Scope.close(childScope, parentExit)` — never `app.closeApp()` / `session.end({ reason })`.

What that skips, with evidence:

- `packages/app/src/harness.ts:3530-3588` `closeAppBody`: `onAppClose` handlers, extension close, idle-sweep stop, `disposeSession(id, "shutdown")` per session (the **flush** at `:4001` `checkpointForShutdown`), compiler/loop close, credential unregister.
- `packages/session/src/harness.ts:2235-2249`: `end()` runs the `session:command:close` op; `closeBody` sets `terminalStatus = reason === "closed" ? "closed" : "hibernated"` before `super.close()`. A raw scope close would leave the record's status wrong — the resume door refuses `closed` (`:2254-2260`).
- `packages/app/src/harness.ts:3982-4014`: eviction is a _decision_ (`isEvictable`, snapshot barrier, TOCTOU re-guard) before teardown; a scope cannot refuse.

**Correction — link scopes (public API only).** Each owner keeps ONE `CloseableScope` for its own unwind. A parent→child edge is a _link_: `link = Scope.fork(parentScope, sequential)`; `Scope.addFinalizer(link, Effect.promise(() => child.close({ reason: "shutdown" })))`; on the child's own scope, `Scope.addFinalizer(childScope, Scope.close(link, exit))`. Then:

- parent close → link finalizer → child's **verb** (reason chosen by the parent) → child scope unwinds → child's finalizer closes the link → idempotent no-op (`close` on Closed returns `void`, fiberRuntime.js:1886-1888).
- child closes early → child finalizer closes the link → link's finalizer calls `child.close()` → no-op (`closeStarted` latched at `base-harness.ts:2450`) → link detaches from the parent's map (fiberRuntime.js:1877-1881). That IS B-46: `_apps.delete(appId)` is a second finalizer on the link.

This also handles the **two-parent case the note missed**: a spawned session is owned by the app (registry, `:3346` `registry.set`) _and_ subordinate to its spawner (`_children`, `disposeChildren` at `session/src/harness.ts:1274, 2851`). A tree from `fork` cannot express two owners; two links onto one child scope can. A conversation `branch`/`fork`/`reply` is a peer (`session/src/harness.ts:2648-2649`, `:2700`) and gets only the app link.

### F2 — The same corpse bug exists app→session and the note did not list it (HIGH consequence, HIGH confidence)

`packages/app/src/harness.ts:2762-2771`: "A registered but CLOSED entry is a corpse: someone called `session.end()` on the harness directly, which ends the session without telling the app." The app compensates at the _next_ open of that id. That is B-46 one level down (entry in the owner's map with no back-link from the child). The design fixes it for free with the app→session link (F1): the link's second finalizer is `if (registry.get(id)?.session === session) registry.delete(id)` plus `diagnosticSink.forget(id)`. Worth naming in the design as the third instance of the class, and worth a test ("`session.end()` called directly frees the id in the app").

### F3 — Effect-Context substrate: reject (MEDIUM-HIGH consequence, HIGH confidence)

- ADR 102 §"The mechanism already exists": _"the harness-ownership tree and the bus tree are separate trees joined at the bus-factory seam. A session's bus can parent to any node; it does not mirror gateway → app → session ownership."_ "Substrate inheritance = Effect context services provided per scope, defaulting to the parent's, aligned with the scope-node bus tree" re-merges the two trees ADR 102 split.
- `resolveSessionSubstrate` (`app/src/harness.ts:4093-4130`) already resolves once and threads `AppSubstrate` as a value into every sub-harness and the session (`:2855-2860`, `:2886`, `:2909`, `:3084`). B-41 is fixed by value threading; there is no second consumer for a Context-based read.
- Every harness reads `this.bus` / `this.inbox` / `this.journal` as fields from Promise code; substrate slot factories are **synchronous by contract** (`resolve-slot.ts:36-41` throws on a Promise). Making them Context services means every read becomes an Effect with the right environment — a rewrite with no bug behind it.

Keep the note's original shape: the owner's scope record _carries_ the resolved substrate as a value (`scope.substrate` in the note), and the **node lease** (`ScopeNodeLease.release`, `spec/protocol/bus.ts:144-148`) is an `acquireRelease` on the lifetime scope. Lifetime tree holds the lease; bus tree decides topology. Separate, as ADR 102 requires.

### F4 — Ordering: unwind is reverse-acquisition, but quiesce is not (MEDIUM consequence, HIGH confidence)

Concrete order changes if everything becomes a scope finalizer:

**App** (`closeAppBody :3530-3588`), today: `onAppClose` → extension `onClose` (reverse) → sessions (shutdown) → compiler/loop → credentials → substrate. Reverse-acquisition: sessions → extensions (installed in `extensionsReady`, ctor-time, `:1656`) → credentials/loop/compiler (ctor order reversed) → substrate.

- Extensions move from _before_ to _after_ sessions. That is arguably the correct order (an extension's shared pool should outlive the sessions that use it), and no test pins the current cross-mechanism order (`app-extensions.spec.ts:73` pins only extension-vs-extension). Decision needed; my recommendation is accept LIFO here.
- `onAppClose` (`:2564`) is documented as "observe pre-shutdown state". It is a **hook**, not a finalizer. It must stay a pre-unwind phase (or become `onBeforeAppClose` on the op). Do not fold it into the scope.

**Gateway** (`closeBody :1774-1872`), today: `connectors.stop()` → transports → apps → `ownedConnectors.close()` → gateway-extension `onClose` → extension bus unsubs → `internalCloseHandlers` (cluster) → substrate. Acquisition order: substrate, scopeNodes (`:619`), `ownedConnectors` (`:699`), extensions install (`:768`), cluster internal handler (`create-gateway.ts:122`), apps, transports (`listen`). Reverse-acquisition: transports → apps → cluster → extensions → connectors → scopeNodes → substrate.

- `connectors.stop()` first is a quiesce step, not a release — stays in the verb.
- Cluster wrappers would close **before** extensions (today after). The comment at `:1859-1862` wants cluster teardown "after apps close (so cluster wrappers see their final outbound writes)"; an extension's final events written during its `onClose` would no longer reach the cluster. Either (a) register the cluster handler _before_ extensions install (so LIFO puts it after), or (b) keep `internalCloseHandlers` as an explicit late phase. (a) is one line in `createGateway` and is the honest fix.
- `gateway-extensions.spec.ts:442` pins `["app-close", "gateway-ext-close"]` — LIFO preserves it.

**BaseHarness** (`close() :2449-2510`): teardown → interceptor-parent detach → **inbox detach** → `onClose` LIFO. If the inbox registration becomes an `acquireRelease` finalizer it is the _last_ thing the ctor registers, so it unwinds _first_ — preserving today's order for ctor-time handlers — but any `onClose` registered **after** `super()` (e.g. `SessionHarness` `:1274` `disposeChildren`, `:1285`, `app :1328, :1345`) would unwind _before_ the inbox detach. That is a behavior change (handlers run while the harness can still receive). Arguably better (matches the `teardown` rationale at `:2427-2429`), but decide it explicitly. Least-churn option: keep the inbox detach explicit in `close()` before `Scope.close`, exactly as today.

Recommendation: state the model as **`close() = quiesce (verb, policy-ordered) → teardown (subclass hook) → Scope.close (reverse acquisition)`**. Then "reverse of acquisition" is exactly true for the third phase, and nothing in the first two is smuggled into a finalizer bag.

### F5 — Finalizer failure surfacing changes `close()` from non-rejecting to rejecting (MEDIUM consequence, HIGH confidence)

Effect's `close` (fiberRuntime.js:1885-1903) runs _every_ finalizer via `core.exit(fin(exit))` and then `exitCollectAll` — no finalizer is skipped, and the returned Exit **fails** if any finalizer failed (causes combined `sequential`/`parallel`). That matches "log and continue" for the _running_, but "surface in the close exit" — if propagated out of `closeApp()` / `end()` — makes `await app.closeApp()` start rejecting when any extension's `onClose` throws. Today only `teardown` failures re-throw (`base-harness.ts:2509`); handler failures are `console.error`ed (`:2500-2503`). `close-teardown.spec.ts:100-113` asserts the non-blocking half; nothing asserts non-rejection, but the current contract everywhere is "best effort".

Recommendation: `Scope.close(...)` → `Effect.exit` → log the collected causes → do **not** reject the verb for finalizer failures; keep re-throwing `teardown` failures only. Optionally publish a `*:close` terminal envelope with the failure list (bus-only, so it is observable without changing the Promise contract). If Ryan wants close to reject, do it as a separate, named decision with a ledger entry, not as a side effect of the mechanism.

### F6 — Effect API semantics: what holds, what does not (verified against 3.22.0 source)

| Claim                                     | Effect 3.22 behavior                                                                                                                                                                                                                                 | Verdict                                                                                                                                                                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Early child close detaches from parent    | `fork` installs a child finalizer that `delete(key)`s from the parent's map (fiberRuntime.js:1877-1881)                                                                                                                                              | Holds                                                                                                                                                                                                          |
| Parent close cascades to children         | Parent finalizer is `newScope.close(exit)` — raw (`:1875`)                                                                                                                                                                                           | Holds mechanically; wrong for us (F1)                                                                                                                                                                          |
| Finalizer ordering                        | `Array.from(finalizers.values()).reverse()` — reverse insertion when `sequential` (`:1889`)                                                                                                                                                          | Holds                                                                                                                                                                                                          |
| Idempotency                               | `Closed` → `core.void` (`:1886-1888`); state flips to `Closed` _before_ finalizers run, so a re-entrant close inside a finalizer is a no-op                                                                                                          | Holds; matches `closeStarted`                                                                                                                                                                                  |
| Add after close                           | `addFinalizer` on a `Closed` scope runs `fin(this.state.exit)` immediately (`:1905-1912`)                                                                                                                                                            | Holds — and **fixes a latent leak**: today `onClose(h)` after `close()` pushes onto `closeHandlers` and never runs (`base-harness.ts:2406-2408`, no closed check)                                              |
| Finalizers that throw / defect            | Each runs under `core.exit(...)`; defects are captured; all run; combined failure returned (`:1890-1903`)                                                                                                                                            | Holds (see F5 for policy)                                                                                                                                                                                      |
| Sibling-parallel, within-owner-sequential | Strategy is fixed **per scope** at `scopeUnsafeMake(strategy)`; siblings are finalizers _of the parent_ alongside the parent's own finalizers                                                                                                        | **Not one flag.** Needs a structure: `ownerScope (sequential)` → `childrenScope = fork(owner, parallel)` → each child link forked from `childrenScope`. Expressible, but it is a shape, not a setting          |
| `acquireRelease`                          | `uninterruptible(tap(acquire, a => addFinalizer(exit => release(a, exit))))` (`:1301`); requires `Scope` in the environment — provide with `Scope.extend(effect, scope)` (`:1927`), NOT `Scope.use` which closes on success (`:1931`)                | Holds; use `Scope.extend` + `Effect.onExit(exit => isFailure ? Scope.close(scope, exit) : void)` for "fail closes, success stays open"                                                                         |
| Interruption during construction          | `acquireRelease` makes acquire uninterruptible; but our construction is Promise-based (`Effect.promise`), which cannot be interrupted mid-flight (the fiber stops waiting; the promise runs on). No `AbortSignal` is threaded through `buildSession` | **Nothing gained** unless construction takes a signal (`Effect.tryPromise((signal) => …)`). Do not claim it                                                                                                    |
| Finalizer runtime / fiber refs            | `addFinalizer` restores acquire-time FiberRefs when the finalizer runs (`:1305-1318`); Tracer/services come from the _runtime that runs `Scope.close`_                                                                                               | Run `Scope.close` inside the close op (which already runs on the telemetry `ManagedRuntime`, `app :2456-2463`), and keep `telemetryRuntime.dispose()` **outside** the scope, after the op (`:2468`) — as today |
| Removing a finalizer                      | No public API. `fork` + early `close` is the idiom (`withEarlyRelease`, fiberRuntime.js:1817)                                                                                                                                                        | See F7                                                                                                                                                                                                         |

Unsure / not verified: whether `Effect.runSync(Scope.addFinalizer(...))` is safe from a synchronous `onClose(h)` call. `addFinalizer` is `core.suspend` and, on an Open scope, synchronous — fine. On a **Closed** scope it runs `fin(exit)` inline, which for a Promise-backed finalizer is async → `runSync` throws `AsyncFiberException`. `onClose` must therefore use `Effect.runFork` (fire-and-forget, acceptable for a late registration) or branch on a locally tracked `closeStarted`. Flagging rather than asserting the exact exception type.

### F7 — Many-short-lived acquisitions need a forked child scope, or the owner scope grows unbounded (MEDIUM consequence, HIGH confidence)

`openEventIterators` (`app :1275, :2433-2437`) and `gatewayExtensionBusUnsubs` (`gateway :879-882`) remove their entry on early release. A naive `addFinalizer` per `events()` iterator never removes anything (no public remove) — the app scope's `finalizers` Map grows with every `events()` call for the life of the app. Idiom: each such resource is `Scope.fork(ownerScope)` + `addFinalizer(child, release)`; early release = `Scope.close(child)` which deletes its key from the owner (fiberRuntime.js:1877-1881). State this in the design so the implementer does not create a slow leak while fixing leaks.

### F8 — Where construction converts to Effect: the lead's lean is right, with one precise cut (MEDIUM consequence, MODERATE confidence)

Constructors stay synchronous; each owner gets a `make`/`run` boundary. The one place the scope model pays off _inside_ `BaseHarness` is the inbox registration: `inbox.register(...)` is already an `Effect<Unsubscribe, InboxError>` (`base-harness.ts:1254-1259`), and today's `ready`-then-detach dance (`:2477-2492`, tested at `close-teardown.spec.ts:126` "releases the address when close races the registration") exists _because_ release is not tied to acquisition. `acquireRelease(register, unsub => sync(unsub))` extended over the harness scope gives: registration fails → no finalizer → nothing to release; close races registration → `addFinalizer` on the Closed scope releases immediately. Structural, and it deletes the dance. Whether to take this in step 1 or hold it (F4's inbox-order question) is the only judgment call.

For app/session construction: `buildSession` stays a Promise function; it receives the session's `CloseableScope` (created in `createSessionBody` where `claimed` is today, `:2615`) and `SessionHarness` **adopts** it via an option — that is the design's central move, since "the sub-harnesses are built before the `SessionHarness` whose `onClose` could own them" (note §"What exists"). `createSessionBody`'s catch becomes `Scope.close(scope, Exit.fail(err))`. Nine `claimed.push` sites (`:2790, :2797, :2856, :2893, :2915, :2970, :3077, :3230`) become the acquisitions.

### F9 — ADR 27 / third-party extensions: compatible without importing Effect (LOW consequence, HIGH confidence)

The public seams stay Promise-typed: `BaseInstaller.onClose` (`spec/protocol/app-extension.ts:261`), `SessionSubstrateParent.onClose` (`spec/protocol/session-harness.ts:77`), `HarnessShell.onClose` (`base-harness.ts:265`), `Factory` (`spec/protocol/factory.ts:59`). Framework wraps `() => void | Promise<void>` as `Effect.promise`. `spec` already depends on `effect` for the `Factory` Effect arm, so exposing `Scope.Scope` later (`installer.scope`) is possible; do not add it until an Effect-native extension exists (three-consumers rule). Note: `resolve-slot.ts:43` returns an Effect-returning factory's Effect _as the substrate object_ — a latent bug ADR 31 promised to support; the scope work is the natural moment to run Effect factories with `Scope.extend(scope)` (sync ones via `runSync`).

### F10 — Hibernate / evict / resume: the scope is residency, and the design should say so (LOW consequence, HIGH confidence)

The session's scope closes on `evict`/`shutdown` (`disposeSession :4008`) and a resume builds a **new** scope (`resumeSessionBody → createSessionBody :2234`). Everything durable — `SessionRecord`, per-harness store scopes, `taskStore`/`taskExecutors` (app-scoped so detached tasks outlive the harness, `:2882-2886`) — is deliberately _not_ a scope resource; `destroySession` drops store scopes explicitly as a step (`:3612-3617`). Name it: **a session scope is the in-memory residency of a session, never the session.** Otherwise someone will `acquireRelease` a store scope and eviction will delete conversations.

### F11 — Journaling policy on close ops: unchanged, one nuance (LOW consequence, HIGH confidence)

Close ops remain `bus-only` (ADR 31 Option G; `app :~1300` policy override, `session :1039`). `Scope.close` runs _inside_ the op body, so a finalizer closing the journal is still safe. The nuance: with link scopes, a parent's finalizer invoking the child's verb runs a nested op _inside_ the parent's close op — that is today's shape too (`gateway.closeBody → app.closeApp() → session.end()`), so no new journaling hazard.

---

## Steel-man for NOT unifying

- **Cost now.** B-43 is `try { await app.appReady } catch (e) { await app.closeApp().catch(() => {}); throw e }` at `gateway :1545` (~5 lines). B-45 is `if (!this.credentialsInherited) this.onClose(() => this.credentials.close())` (~1 line). B-46 is `app.onAppClose(() => this._apps.delete(appId))` at `:1547` (~1 line). Three targeted fixes ≈ 10 LOC with tests, versus a cross-package refactor across the two largest files in the repo (`app/src/harness.ts` 4460 lines, `session/src/harness.ts` 4568).
- **Distinct semantics, not duplication.** Several "parallel mechanisms" are different _phases_: `onAppClose` is an observer hook; `registerAll`'s rollback is failure-only; `disposeSession` is a decision + flush; `openEventIterators` is early-release. Folding them into one finalizer bag loses the distinctions unless they are re-encoded (F4, F7).
- **The ledger's fixed bugs stayed fixed.** B-35/41/42 are green with pinned tests; reexpressing them is churn with regression risk and no adopter-visible gain.

Why I still say adopt: seven instances of one class in a week (`DX-LEDGER.md:78-89`, plus the failed-create leak, plus F2's corpse) is not a coincidence; it is the _absence of a mechanism_. Each fix patched a gap between two lists; the next owner-held resource (a per-session inbox override, a connector, a channel) opens a new gap. The scope makes "acquired ⇒ released" the default path rather than a discipline. And step 1 (below) pays for itself alone by deleting `pendingCloseHandlers`, the ready/detach race, and the after-close `onClose` leak.

## Alternative seams considered

- **Effect `Layer` per owner** (`Layer.buildWithScope`): the standard Effect answer to "construct a graph of resources, fail closes everything, success keeps the scope open". Rejected for now: harness construction is Promise/ctor-based and `Layer` wants the whole graph as Effects; it is the right end-state if the depless/Effect-native path (ADR 44) ever converts construction, not a v2.0 move.
- **Promise-based scope in runtime (the note's original).** Cheaper to read, no `runSync`/`runFork` edges. But we would re-implement exactly `ScopeImpl` (reverse order, collect exits, add-after-close, fork/detach) and lose the ability to run Effect-native acquisitions (`inbox.register`, `subscribeBus` fibers, `LocalPubSub`'s existing `acquireRelease` at `pubsub/src/local-pubsub.ts:153`). Lead's revision (stay inside Effect) is right; keep the Promise-typed public face.

## Recommended shape

```
BaseHarness
  readonly scope: Scope.CloseableScope           // created FIRST in the ctor (deletes pendingCloseHandlers)
  onClose(h)   = Scope.addFinalizer(scope, Effect.promise(h))    // runFork; Promise face unchanged
  close()      = teardown() → interceptor-parent detach → [inbox detach] → Scope.close(scope, exit)
                 finalizer failures: collected + logged, close() does not reject (F5)

Owner (gateway | app | session)
  own scope (sequential) — its unwind
  children scope = Scope.fork(own, parallel) — siblings close in parallel (F6 row 7)
  per child: link = Scope.fork(children, sequential)
     addFinalizer(link, () => child.close({ reason }))   // the VERB, never Scope.close(childScope)
     addFinalizer(link, () => ownerMap.delete(childId))   // B-46 / F2
     addFinalizer(childScope, () => Scope.close(link))     // early child close detaches
  construction: build(scope) — Promise code; acquisitions = acquireRelease over Scope.extend(scope)
     failure → Scope.close(scope, Exit.fail(err)) then rethrow (deletes `claimed`)
  short-lived resources (events() iterators, bus subs): fork + early close (F7)
  substrate: a VALUE on the owner's record, resolved once; node lease is an acquisition (F3)
  quiesce steps (onAppClose, connectors.stop, transports, session flush) stay in the verb body (F4)
```

Naming: call it the owner's **lifetime scope**; call the session's one the **residency scope** in docs (F10). Do not call links "children" — a spawned session has two links and one scope.

## Incremental landing order

0. **Targeted B-43 / B-45 / B-46 first** (≈10 LOC + 3 tests). They close ledger items now and become the regression tests the arc must keep green. Cheap, independent, and they make the arc a refactor rather than a bug fix.
1. **`@agentick/runtime` — `BaseHarness.scope`.** Replace `closeHandlers` + `pendingCloseHandlers`; `close()` unchanged in observable order (keep the explicit inbox detach for now — F4's last bullet is a separate decision). Tests: `close-teardown.spec.ts` (6) and `create-factory.spec.ts` must pass unchanged; add "onClose after close runs immediately" and "finalizer failures are collected, close resolves". Optionally take the `inbox.register` `acquireRelease` here (F8) if the inbox-order decision is made.
2. **`@agentick/app` — session residency scope.** Create the scope in `createSessionBody`; `SessionHarness` adopts it (`options.scope`); delete `claimed`, `releaseExtensions` as a value, `resolveSessionSubstrate`'s handler list, the double `session.onClose(releaseSubstrate)` (`:2797` + `:3231`); node lease as acquisition. Add the app→session link (F2) and the spawner→child link (F1). Tests: `session-extensions.spec.ts:173` (LIFO), `session-substrate-factory.spec.tsx` (B-41), the failed-create leak test, plus new: "direct `session.end()` frees the id".
3. **`@agentick/app` — app scope.** Construction + `appReady` inside the scope (B-43 reexpressed); credentials (`registerAll` rollback → acquisitions; B-42/B-45 reexpressed); `extensionCloseHandlers` → scope (accept the extension-after-sessions order, F4); `onAppClose` stays a pre-phase; `events()` iterators → forked child scopes (F7). Tests: `app-extensions.spec.ts:73`, `credentials-slot.spec.tsx`.
4. **`@agentick/gateway`.** Gateway↔app link (B-46 reexpressed); `gatewayExtensionCloseHandlers`, `internalCloseHandlers`, `gatewayExtensionBusUnsubs` → scope with the cluster-handler ordering decision (F4); `connectors.stop()` and transports stay quiesce steps. Tests: `gateway-extensions.spec.ts:406-442`, cluster wrapper specs (`packages/cluster/src/__tests__/*`, 7 `onClose` sites in `cluster/src/define.ts`).
5. **Docs.** ADR amendment to 31 (close = quiesce → teardown → unwind; link scopes; residency), a line in 102 confirming the lifetime tree ≠ bus tree, STATUS.md.

Each step is independently green and shippable. Steps 2-4 partition by package, so they can run in parallel after step 1 lands.

## Blast radius

- Packages changed: runtime (BaseHarness, `resolve-slot`), spec (only if `scope` is surfaced; not required), app, session (adopt scope; `disposeChildren` becomes a link), gateway, create-gateway. Cluster/subscriptions/skills/mcp use `onClose` (2-7 sites each) and are untouched as long as the Promise face stays.
- Adopter-visible: (a) app extension `onClose` fires after sessions dispose, not before; (b) cluster teardown vs extension teardown order at the gateway (choose); (c) `onClose` registered after close now runs instead of silently leaking; (d) if F5 is ignored, `closeApp()` starts rejecting — do not let that happen by accident.
- Test churn: low if order decisions in F4 are made up front. ~10 spec files reference close order; the pinned assertions I found are all LIFO-within-one-list and survive.

## Conditions under which I would recommend against

- If the team will not commit to **verb-through-links** (F1) and wants raw `Scope.fork` cascades for "simplicity": reject — it silently breaks eviction/shutdown checkpoints and record status.
- If substrate is moved into Effect Context (F3): reject that part — it re-couples two trees ADR 102 separated and rewrites every `this.bus` read for no bug.
- If it cannot land incrementally with step 0 first: the arc becomes a multi-week refactor of two 4.5k-line files holding three open ledger bugs hostage. Land the 10 LOC first.
