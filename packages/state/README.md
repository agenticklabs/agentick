# @agentick/state

**State is the half of session storage the model never sees.** A string-keyed cell set that survives component remounts and session resume, with per-key subscription — a filter set, a cursor, a cached fetch result, anything your code needs to remember and the model has no business reading.

That exclusion is the design, not an omission. Nothing here renders into context and no tool reaches it, so a value you put in state cannot be leaked into a prompt by accident or overwritten by a model that decided it knew better. When you _do_ want the model in the loop, that's [@agentick/knobs](../knobs) — same shape, opposite policy.

## Install

```bash
npm install @agentick/state
```

Subpaths: `/react` (hook), `/client` (browser-side handle), `/testing` (stub + conformance suite).

## Quick start

```tsx
import { Section } from "@agentick/compiler-react";
import { useSessionState } from "@agentick/state/react";

export function DraftStatus() {
  const [revisions, setRevisions] = useSessionState("draft.revisions", 0);

  return (
    <Section id="draft">
      {revisions === 0 ? "No draft yet." : `Draft revised ${revisions} times.`}
    </Section>
  );
}
```

`useSessionState` is a `useSyncExternalStore` binding over the session's cells, not a `useState` cell. Unmount the component, remount it, resume the session in another process — the value is still there. It returns `initial` while the key is absent and never writes it: a render stores nothing, so a remount never clobbers what's already stored.

## Choosing between state and knobs

|                 | `@agentick/state`   | `@agentick/knobs`                 |
| --------------- | ------------------- | --------------------------------- |
| Model can read  | no                  | yes — rendered by `<Knobs />`     |
| Model can write | no                  | yes — the `knob_set` tool         |
| Value type      | `unknown`           | `string \| number \| boolean`     |
| Descriptors     | none                | type, bounds, options, `validate` |
| Purpose         | the adopter's stash | model-facing tunable parameters   |

Everything else is shared: both are cells behind an audited write path, both are store-backed, both ship a client handle.

## The programmatic surface

`session.state` is the same cell set without React. Reads are synchronous; writes are operations with `requested → terminal` envelopes on the bus.

```ts
await session.state.set("draft.revisions", 3);

session.state.get("draft.revisions"); // 3 (typed unknown — narrow at the call site)
session.state.has("draft.revisions"); // true
session.state.list(); // readonly StateListEntry[] — [{ key, value }, …]

const off = session.state.subscribe("draft.revisions", () => rerender());
session.state.subscribeAll(() => refreshDashboard());

await session.state.update("draft.revisions", (n) => (n as number) + 1);
await session.state.delete("draft.revisions"); // fires the subscriber too
off();
```

Each write verb also takes its command input whole: `set({ key, value })`, `update({ key, fn })`, `delete({ key })`. The positional form builds that same object, so journals, interceptors and the wire see `{ key, value }` either way. `ctx.state` and the client handle take both shapes too.

`set` and `delete` are inbox-addressable at `state:{scopeId}` — `state:set` and `state:delete` — so a message from outside the process runs the identical operation an in-process call would. `state:update` carries a function, so it is in-process only.

> [!IMPORTANT]
> `get` cannot distinguish "absent" from "present, holding `undefined`" — like `Map.get`. Presence is a `has()` question, and `has()` is a key-membership check all the way down to the stored cell. An `undefined`-valued key survives write-through and `hydrate()` as a _present_ key.

That distinction is why `useSessionState` checks `has()` before falling back to `initial`, instead of testing the value it reads back.

## Host code and the render tree meet on a key

Anything holding the session writes the cell; anything in the tree reading the same key re-renders. That is the cheapest route from a server-side result into the model's context — no props to thread, no provider to mount.

```tsx
import { Section } from "@agentick/compiler-react";
import { useSessionState } from "@agentick/state/react";
import type { SessionHarnessProtocol } from "@agentick/spec";

// An HTTP route, a queue worker, a tool handler — anywhere the session is in hand.
async function recordSearch(session: SessionHarnessProtocol, hits: number) {
  await session.state.set("search.lastHits", hits);
}

function SearchStatus() {
  const [lastHits] = useSessionState<number | null>("search.lastHits", null);
  if (lastHits === null) return null;
  return <Section id="search-status">Last search returned {lastHits} hits.</Section>;
}
```

Two components reading the same key share one cell for the same reason — write in one, the other re-renders.

## Tool handlers write through `ctx.state`

A tool handler reaches the same cells through `ctx.state`, so what it writes is what the next step renders. `update` reads and writes in one step inside the operation, so parallel tool calls updating one key all land — a `get` followed by a `set` would lose one of them.

```tsx
import { createTool, Section } from "@agentick/compiler-react";
import { useSessionState } from "@agentick/state/react";
import { z } from "zod";

const AddTodo = createTool({
  name: "add_todo",
  description: "Add a todo",
  inputSchema: z.object({ title: z.string() }),
  handler: async ({ title }, { ctx }) => {
    await ctx.state!.update<string[]>("todos", (todos = []) => [...todos, title]);
    return "added";
  },
});

function Todos() {
  const [todos] = useSessionState<string[]>("todos", []);
  return <Section id="todos">Open: {todos.join(", ")}</Section>;
}
```

| Method            | Returns                                                     |
| ----------------- | ----------------------------------------------------------- |
| `get<T>(key)`     | `T \| undefined`                                            |
| `set(key, value)` | `Promise<void>` — journaled write                           |
| `update(key, fn)` | `Promise<void>` — `fn(current)`, read and write in one step |
| `delete(key)`     | `Promise<void>` — journaled removal                         |

`ctx.state` is optional on the handler ctx: an MCP-server dispatch has no session behind it. Under `createApp` it is always present.

## A function root reads through `ctx.state`

`ctx.state(key, initial)` is `useSessionState` without the setter: it returns the stored value, or `initial` when the key is absent, and writes nothing. It is read-only; writes go through a handler's `ctx.state` or `session.state`.

```ts
const Todos = component((_props, ctx) =>
  section({ id: "todos" }, `Open: ${ctx.state<string[]>("todos", []).join(", ")}`),
);
```

`useSessionState` reads its value through the same call and adds the subscription and a setter that, like `useState`'s, takes a value or `(previous) => next`. An updater runs as one `update`, so two in a row both land.

## Durable values

Values are backed by a `Store` of `{ scope, key, value }` cells; the synchronous read surface is a cache over it, so reads never await. The store is the `state` slot of `createApp`, and it defaults to one in-memory store per app — the lifetime an evicted session needs to come back with its cells. Inject an adapter and state outlives the process too; `hydrate()` rebuilds the read cache from whichever it is.

One store backs every session. Cells carry the scope of the harness that wrote them and reads select on it, so two sessions using the same key never see each other's value.

```tsx
import { createApp } from "agentick/react";
import { createStateStore } from "@agentick/state";

const app = await createApp(<Agent />, {
  model,
  state: { store: createStateStore() }, // swap for a durable adapter
});
```

`persist()` and `hydrate()` are the checkpoint pair the session fans out on snapshot and restore: `persist` awaits the writes still in flight (rejecting if one failed, which aborts the caller's unmount), `hydrate` replaces the read cache with this scope's cells from the store. `branch()` is the fork transport — it copies a source session's partition onto this one at the store layer and leaves the read cache alone, because a fork always follows it with a `hydrate`. Branching into a partition that already holds cells is a no-op, so a retried fork never clobbers a child that has diverged.

> [!WARNING]
> Values are stored as-is with no serialization contract. A function, a class instance, or a live handle is fine in-process and gone once a cell comes back out of a real store. If it has to survive a restart, keep it JSON-shaped.

## Over the wire

Four verbs project onto the dynamic-command lane, deny-by-default like every sibling: `state/get`, `state/list`, `state/set`, `state/delete`. Importing `@agentick/state/client` registers `session.state` on the wire client:

```ts
import "@agentick/state/client";

const state = client.session(sessionId).state;

state.subscribe(() => render(state.list())); // zero-arg store contract
state.list(); // readonly StateListEntry[]
state.get("cursor"); // { key, value } | undefined — the row, not the bare value

await state.set("cursor", 4);
await state.delete("draft");
await state.refresh(); // force a re-poll
state.close();
```

**RPC-backed, not channel-backed.** There is no delta channel for state — it isn't model-visible, so nothing was already fanning its changes out. The read side is a poll: an eager `state/list` seeds the local snapshot and every mutation re-fetches it. `list()` and `get()` read that snapshot synchronously, which is what lets the handle drop straight into `useSyncExternalStore`.

`stateHandle(client, sessionId)` is the same handle as a free factory when you'd rather compose than rely on the registered slot.

## API

### `@agentick/state`

| Export                                                | Purpose                                                                          |
| ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| `StateHarness` / `StateHarnessOptions`                | The implementation, for direct construction                                      |
| `createStateStore()`                                  | The bundled in-memory value store                                                |
| `StateHandle` (type)                                  | What `session.state` exposes                                                     |
| `HandlerState` (type) / `createHandlerState(resolve)` | A tool handler's `ctx.state`, over a `StateHandle`                               |
| `withHandlerState()`                                  | Session extension providing `ctx.state`; the `state` slot installs it by default |
| `StateReader` (type)                                  | A render's `ctx.state(key, initial)`                                             |
| `StateEntry` / `StateStoreQuery` (types)              | The stored `{ scope, key, value }` cell and its query                            |
| `StateStore` (type) / `stateStoreKey()`               | The `Store` seam at state's parameterization, and its key                        |
| `StateDefinition` (type)                              | The `createApp({ state })` slot — durability, nothing else                       |
| `stateScope(sessionId)`                               | The store partition a session's state occupies                                   |

### `session.state`

| Method                | Returns                                          |
| --------------------- | ------------------------------------------------ |
| `get(key)`            | `unknown` — the value, or `undefined`            |
| `has(key)`            | `boolean` — key membership, independent of value |
| `list()`              | `readonly StateListEntry[]` — `{ key, value }`   |
| `set({ key, value })` | `Promise<void>` — journaled write                |
| `delete({ key })`     | `Promise<void>` — journaled removal              |
| `update({ key, fn })` | `Promise<void>` — `fn(current)` in one step      |
| `subscribe(key, fn)`  | Fires when that key changes, deletes included    |
| `subscribeAll(fn)`    | Fires on any entry change                        |

On a `StateHarness` instance, additionally: `onChange(fn)` (typed `ChangeEvent` push — `set` yields add/update, `delete` yields remove), the checkpoint pair `persist(ctx)` / `hydrate(ctx)`, the fork hook `branch(ctx)`, and the construction seed `seed(values)`.

### `@agentick/state/react`

| Export                             | Purpose                                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------------------- |
| `useSessionState<T>(key, initial)` | `readonly [T, SessionStateSetter<T>]`; the setter takes a value or `(previous) => next` |

### `@agentick/state/client`

| Export                           | Purpose                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| `session.state`                  | Registered on import: `list` / `get` / `set` / `delete` / `refresh` / `subscribe` / `close` |
| `stateHandle(client, sessionId)` | The same handle as a free factory                                                           |
| `StateClientHandle` (type)       | The handle contract                                                                         |

### `@agentick/state/testing`

| Export                       | Purpose                                      |
| ---------------------------- | -------------------------------------------- |
| `stubStateHarness(initial?)` | A real harness instance on its own substrate |
| `runStateHarnessConformance` | Certify an alternate implementation          |

## Patterns

**Model-visible instead?** [@agentick/knobs](../knobs) is this package plus descriptors, a validation pipeline, and a tool the model calls.

**Rendering.** [@agentick/compiler-react](../compiler-react) owns `<Section>`, `createTool`, and the bridge context `useSessionState` reads.

**Shapes.** [@agentick/spec](../spec) owns `StateListEntry`, `StateSetInput`, `StateDeleteInput`, and the `Store` seam a durable adapter implements.

**Client.** [@agentick/client-core](../client-core) owns the `ClientHandle` / `Enumerable` contracts and the session sub-handle registry the `/client` subpath registers into.

## Roadmap & known gaps

- **No live client mirror.** The client handle polls. State has no snapshot-plus-delta channel, so a UI bound to it updates after its own mutations, not when the session mutates a key on its own. The wire codec for such a channel has to encode a present-but-`undefined` value explicitly, or the key vanishes on apply.
- **No model-facing tools.** There are deliberately no `state_get` / `state_set` tools. Whether session state should ever get a model surface — and how that would relate to knobs — is an open policy question, not a missing feature.

## Verified by

- `src/__tests__/harness.spec.ts` — `set` and `delete` emitting `requested → terminal` envelopes, inbox addressability for both verbs, and the conformance suite: the sync surface, set/subscribe, delete, the construction seed, the checkpoint section (persist → hydrate on a fresh instance sharing the store, replace semantics, scope partitioning, persist rejection) and branch section (copying the source scope, leaving the parent untouched, no-op into a non-empty scope, an empty source resolving inert).
- `src/__tests__/store-backing.spec.ts` — every `set` / `delete` / `seed` reaching the store, upsert on re-set, `hydrate()` replacing the read cache and pinging subscribers without emitting deltas, a sibling scope's cells staying invisible, cells set on one harness reading back on a second sharing the store, `persist()` surfacing a failed store write, the construction seed upserting over a hydrated cell rather than wiping it, and the `undefined`-value round-trip staying a present key.
- `src/__tests__/change-stream.spec.ts` — the `onChange` seam: add vs update on `set`, remove on `delete`, nothing for a no-op delete, the presence-based discriminator (`set(undefined)` then `set(value)` reads as add then update), unsubscribe, and multiple projections on one stream.
- `src/__tests__/integration-with-compiler.spec.tsx` — against the real compiler: `useSessionState` and `ctx.state` reading `initial` on first render without storing it, not overwriting an existing value on remount, surviving unmount → remount, re-rendering on an external `set`, and two updater calls in a row both landing.
- The conformance suite's positional section + `src/__tests__/harness.spec.ts` — `set(key, value)` / `update(key, fn)` / `delete(key)` behaving like the object form and journaling the identical command input, and a positional call missing a field rejecting with a `TypeError`.
- `src/__tests__/handler-state.spec.ts` — `ctx.state` taking both call shapes for `set` / `update` / `delete`.
- The conformance suite's update section — `update` writing `fn(current)`, receiving `undefined` for an absent key, and ten concurrent updates on one key all landing.
- `packages/app/src/__tests__/render-rule-context.spec.tsx` — a handler's `ctx.state.update` read by a function root's `ctx.state` and by `useSessionState`, with identical requests in both compilers.
- `packages/app/src/__tests__/handler-state.spec.tsx` — at `createApp`: a handler's `ctx.state.update` visible to the next step's `useSessionState`, two parallel tool calls updating one key both landing, and `session.state` reading what a handler wrote.
- `src/client/__tests__/state-handle.spec.ts` + `session-state.spec.ts` — the eager `state/list` poll seeding `list()`/`get()`, each verb's request shape (identical for the positional and input-object forms), fire-and-refetch after a mutation, `refresh()` resolving the fresh snapshot, the zero-arg `subscribe` contract, and `session.state` self-assembling on the client session handle.
- `src/conformance.ts` — `runStateHarnessConformance`: the protocol battery, including `list()` returning `{ key, value }` entries.
- [@agentick/transport-in-process](../transport-in-process) `src/__tests__/wire-reads-e2e.spec.ts` — `state/get`, `state/list`, and `state/set` round-tripping the real gateway and dynamic lane, enumerating via `commands/list`, with deny-by-default preserved.
