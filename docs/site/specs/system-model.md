# System model: nodes and edges

Status: design for Ryan's review, 2026-09-30. Builds on `crossings.md` (the Owner kit). Nothing built until approved.

## The model

A running agentick system is a directed multigraph. **Nodes** are the things with a lifecycle (gateway, app, session, harness, transport, extension). **Edges** are typed couplings between them. Communication (bus, inbox, streams) is a separate plane that already works and is out of scope.

Three layers, each small and testable alone:

| Layer                  | Is                                                                        | Prior art                                                       |
| ---------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Owner (`crossings.md`) | a runtime + a scope: `run`, `fork`, `iterate`, `readable`, `close`        | Effect `ManagedRuntime` / `Scope`                               |
| Node                   | identity + a lifecycle state machine + the current Owner (while resident) | OTP `gen_server`, OSGi bundle states                            |
| Edge                   | a typed coupling between two node identities                              | OTP links / monitors / supervision, Kubernetes owner references |

## Node

```ts
interface Node {
  readonly id: string;
  readonly state:
    | "created"
    | "starting"
    | "running"
    | "suspended"
    | "closing"
    | "closed"
    | "failed";
  readonly owner: Owner | undefined; // present while resident (starting, running, closing)
  start(): Promise<void>; // created → starting → running
  suspend(reason): Promise<void>; // running → suspended: owner closes, identity and edges stay
  resume(): Promise<void>; // suspended → starting → running: a new owner
  close(reason: CloseReason): Promise<void>; // any → closing → closed; runs the node's close verb, then its owner
  whenEnded(): Promise<Exit>; // closed | failed, with the reason
  subscribe(listener: (state, reason?) => void): Unsubscribe;
}
type CloseReason =
  | { kind: "ended" }
  | { kind: "shutdown" }
  | { kind: "owner-ended"; owner: string; cause: CloseReason }
  | { kind: "failed"; cause: unknown };
```

- **Suspended is a real state** (Ryan, 2026-09-30): an evicted session is the same node. Suspending closes its Owner (runtime, scope, fibers, resources); identity, persisted state and edges survive. Resume builds a new Owner. Today this is `close({ reason: "evicted" })` plus `hibernated` status plus `resumeSession`, spread across app and session.
- **Close always goes through the node's verb** (the review's point): `close(reason)` runs `session:command:close` / `app:command:close-app` with its hooks and checkpoint, then closes the Owner. Nothing closes an Owner directly except its node.
- **Start order is creation order; stop order is reverse** (Ryan, 2026-09-30). No dependency edges.

## Edge

```ts
connect(from: Node, to: Node, kind: "own" | "link" | "monitor", options?): Edge
```

| Kind      | `from` ends                         | `to` ends                          | `to` fails                                     |
| --------- | ----------------------------------- | ---------------------------------- | ---------------------------------------------- |
| `own`     | `to.close({ kind: "owner-ended" })` | edge removed (e.g. registry entry) | escalates to `from` if it is `to`'s supervisor |
| `link`    | `to` closes                         | `from` closes                      | the other fails                                |
| `monitor` | edge removed                        | `from` notified with the exit      | `from` notified                                |

- **Multiple owners: any owner ends ⇒ the node ends** (Ryan, 2026-09-30; open to discussion). A spawned session has two `own` edges (app registry, spawning session); either ending closes it. The alternative (reference counting: ends when all owners release) fits shared infrastructure like a scope-node bus, which stays a refcounted lease inside the Owner layer rather than an edge kind.
- **Escalation to the parent** (Ryan, 2026-09-30): a failure a node can't handle (a forked fiber's defect, a failed finalizer that matters) goes to its **supervisor**: the `own` edge marked `supervisor` (by default the one created with the node, e.g. the app for a session, the spawner for a spawned session). The supervisor's policy decides.
- **Suspension and edges:** `own` edges survive a suspend in both directions. What happens to `to` when `from` suspends is an open question below.
- **Context flows along the supervisor edge.** Interceptor inheritance and telemetry (tracer, identity attributes) come from the supervisor. This is what `interceptorParent` has been doing implicitly; it becomes a named property of one edge instead of a harness field borrowed for everything.

## The current code, mapped

| Coupling today                                      | Where                                                                                 | Edge                                                                            |
| --------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| gateway ↔ app registry `_apps`                      | `gateway/src/harness.ts:1547`, cleared only in gateway close                          | `own` (gateway → app), supervisor; B-46 is the missing "to ends ⇒ edge removed" |
| app ↔ session registry                              | `app/src/harness.ts` registry; direct `session.end()` leaves the entry (`:2762–2771`) | `own` (app → session), supervisor; same missing half                            |
| session ↔ spawned children                          | `session/src/harness.ts:807–811` `_children`, disposed on parent close                | `own` (spawner → child) + `own` (app → child)                                   |
| session ↔ its sub-harnesses                         | `claimed` list during build, session teardown after                                   | `own`, inside the session's Owner (not graph edges: resources of one node)      |
| app ↔ extensions                                    | `releaseExtensions`                                                                   | resources of the app's Owner                                                    |
| app ↔ credential namespaces in the gateway registry | `registerAll` / `unregisterOwnedCredentials`                                          | resources of the app's Owner, released into the gateway                         |
| harness ↔ interceptor parent                        | `interceptorParent`, `telemetryParent` (`base-harness.ts:1133–1143`)                  | the supervisor edge's context                                                   |
| client subscription ↔ session                       | gateway subscriptions                                                                 | `monitor` (subscriber watches session)                                          |

Rule for what is an edge versus a resource: **an edge joins two nodes with lifecycles of their own; a resource is something one node's Owner acquires and releases.** Sub-harnesses built for a session are resources of that session unless something else can hold them.

## Open questions

1. **Suspend propagation:** when a session suspends (eviction), do its spawned children suspend, close, or stay resident? (Proposed: suspend, since they're owned by it and can resume with it.)
2. **Supervisor policy on escalation:** default is log and close the failed child? Close the supervisor too? Per-supervisor policy like OTP's restart strategies (we don't restart sessions today)?
3. **Any-owner vs refcount:** confirm "any owner ends ⇒ node ends" for every `own` edge we have, or find the case that needs refcount.
4. **Harness as a node:** are sub-harnesses (timeline, knobs, tasks…) nodes with states of their own, or resources of the session's Owner? (Proposed: resources; only gateway, app, session and spawned sessions are nodes in the graph. Keeps the graph small.)

## Proof obligations (for when it's built)

- A state-machine property test: random sequences of start / suspend / resume / close / failure across a random graph of nodes and edges; after each step, every edge's semantics hold, no node is resident without an Owner, no Owner outlives its node's residency, and every node reachable only through ended owners is closed.
- The leak detector from `crossings.md` on in the whole framework suite during migration.

## Decided (Ryan, 2026-09-30)

1. **Spawned children suspend with their parent.** A session with spawned sessions still running is not evictable (the existing "in-flight sessions are never evicted" rule extends to children). "Wake the parent when a child finishes" may become a built-in behavior later; if so it is a property of the edge (a `monitor`-style resume trigger), designed as such, never patched on.
2. **OTP-style supervisors:** per-supervisor strategy (`one_for_one`, `one_for_all`, `rest_for_one`) with restart intensity limits (max restarts per period); past the limit the supervisor itself fails and escalates to its own supervisor. What "restart" means per node type (a session restarts by resuming from its last checkpoint) is part of the node design.
3. **Any-owner vs refcount:** open.
4. **Sub-harnesses are resources of the session's Owner**, with the trade-off below still to settle.

## Trade-off in (4)

Resources can't be supervised on their own: a failure in any resource is a failure of the whole node. Under OTP supervision that means a crash in one sub-harness restarts the whole session. OTP's own answer is that anything that can fail and recover independently should be a supervised child, not a resource. Candidates here are the couplings to external systems: MCP server connections, sandboxes, connectors, transports, task workers. Pure in-memory harnesses (timeline, knobs, state, gates) have no independent failure mode and stay resources.

Proposed refinement: resources by default; external couplings become supervised child nodes of the session or app.
