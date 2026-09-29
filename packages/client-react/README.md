# @agentick/client-react

**React UI hooks for the agentick wire client.** The logic lives in framework-agnostic
stores: the chat store in [@agentick/client](../client) (`createChat`) and every session
sub-handle (`session.timeline`, `session.knobs`, `session.tasks`, …). Each hook here is a
`useSyncExternalStore` over one of them, plus the React lifetime around it.

> [!IMPORTANT]
> This is the **browser** binding for the wire client.
> [@agentick/compiler-react](../compiler-react) (`BridgeProvider` / `useBridges`)
> is the **server-side** JSX→IR surface. Both are React; they point in opposite
> directions. Don't reach for one expecting the other.

## Install

```bash
npm install @agentick/client-react @agentick/client react
```

`react` (>= 19) is a **peer** dependency.

## Quick start

```tsx
"use client";
import { AgentickProvider, useChat } from "@agentick/client-react";
import { http } from "@agentick/transport-http/client";

export function Providers({ children }: { children: React.ReactNode }) {
  return <AgentickProvider transport={http({ url: "/api/agentick" })}>{children}</AgentickProvider>;
}

export function Chat({ threadId }: { threadId?: string }) {
  const chat = useChat({ app: "travel", sessionId: threadId });
  const running = chat.status === "submitted" || chat.status === "streaming";

  return (
    <main>
      {chat.messages.map((message) => (
        <article key={message.key} data-status={message.status}>
          <b>{message.role}</b> {message.text}
          {message.parts.map((part) =>
            part.type === "tool-call" && part.approval ? (
              <button key={part.callId} onClick={() => part.approval!.approve()}>
                Allow {part.label ?? part.name}
              </button>
            ) : null,
          )}
        </article>
      ))}
      {chat.error && <p role="alert">{chat.error.message}</p>}
      {running ? (
        <button onClick={chat.stop}>Stop</button>
      ) : (
        <button onClick={() => chat.send("Plan a weekend in Lisbon")}>Send</button>
      )}
    </main>
  );
}
```

## `<AgentickProvider>`

Owns one client per provider. Pass a `transport` and the provider creates the client,
connects it, and closes it on unmount. Pass a `client` (or a promise of one) and the
caller keeps ownership: the provider neither connects nor closes it.

```tsx
<AgentickProvider transport={websocket({ url: "wss://example.com/agentick" })} options={{ telemetry }}>
```

StrictMode's development double-mount neither reconnects nor closes: the close waits a
macrotask, and the re-run effect cancels it. Hooks receive the client only after the
provider has started the dial, so no store subscribes on a client that never connected.

`useClient()` returns the provider's `Client`, or `undefined` until `createClient`
resolves.

## `useChat(options)`

The chat store for one session. `options` are `createChat`'s (`app`, `sessionId`,
`onBusy`, `fanIn`, `include`, `pageSize`) plus two lifetimes the hook manages:

| Option    | Effect                                                                    |
| --------- | ------------------------------------------------------------------------- |
| `tools`   | Browser tools registered while mounted. Compared by identity: hoist them. |
| `confirm` | A `ConfirmPolicy` for tool confirmations, installed while mounted.        |

It returns the store's `ChatState` — `messages`, `streaming`, `status`, `error`, `asks`,
`openExecutions`, `history` — with `send`, `stop`, `loadOlder` and `clearError`.
`history` carries `status`, `loadingOlder`, `done` and `anchor` for scroll-back (see
[`@agentick/client`](../client#scroll-back)).
Approvals ride the parts (`part.approval.approve()` / `deny()`); pending asks are in
`asks`.

- Omit `sessionId` and the hook mints one per component instance; `chat.sessionId`
  reports it.
- Notifications coalesce per animation frame (`schedule: animationFrame`).
- The store is shared per `(client, sessionId)` and reference-counted. The hook takes a
  reference on mount and gives it back a macrotask after unmount, so StrictMode's
  double-mount keeps one store. Unmounting releases; it never ends the session.
- Before the store is held (the first render), the result is an empty `connecting`
  state. The actions throw until then; effects declared after `useChat` may call them.

## `useSession({ app, sessionId? })`

The `SessionHandle`, or `undefined` until the client exists. The session is opened or
created on the client's first handshake and on every handshake after, never eagerly.

```tsx
const session = useSession({ app: "travel", sessionId: chat.sessionId });
```

## `useValue(source)`

The current value of a `ChannelView` (`session.status`, any `channelView`) or a
`Snapshottable` store (a `Chat`).

```tsx
const status = useValue(session.status); // SessionStatus | undefined
```

## `useHandle(handle)`

Subscribes a component to any handle's enumerable state. The handle carries its
own item type, so `T` is inferred — no annotation, no generic argument.

```tsx
const tasks = useHandle(session.tasks); // readonly TaskInfo[]
const asks = useHandle(session.elicitations); // readonly ClientElicitationHandle[]
```

It works on anything with the read core plus the `Enumerable` profile, which
includes a minted `FilteredView` — those satisfy the same shape structurally, with
no special-casing in the hook. The whole implementation is:

```ts
export function useHandle<T>(handle: ClientHandle & Enumerable<T>): readonly T[] {
  return useSyncExternalStore(handle.subscribe, handle.list, handle.list);
}
```

The third argument reuses `list`, so server rendering returns the same snapshot
without a browser-only path.

### Why there is no `useKnobs` / `useTimeline` / `useElicitations`

Each would be that exact line, with the item type already inferred from the
handle:

```tsx
const entries = useHandle(session.timeline); // vs. a hypothetical useTimeline(session)
```

A named alias adds no typing value over the generic — `useHandle(session.timeline)`
is already `readonly TimelineEntry[]`. It would only add a second way to spell one
call. `useHandle(session.knobs)` **is** the knobs hook.

## `useView(handle, opts?, deps?)`

Some handles mint additional concurrent projections over their one wire
subscription — `session.timeline` today. `useView` owns that projection's React
lifecycle: it mints the view, subscribes to it, and closes it on unmount or when
the deps change.

```tsx
import { useView } from "@agentick/client-react";

function ModelContext({ session }: { session: SessionHandle }) {
  // A second projection. The full window stays live for whoever else reads it;
  // both share ONE subscription.
  const modelOnly = useView(session.timeline, { filter: (e) => e.visibility === "model" });
  return <Transcript entries={modelOnly} />;
}
```

`opts` is captured when the view is **minted**. To re-mint with new options — a
filter that depends on props or state — pass a `deps` array, the same contract as
`useMemo` and `useEffect`:

```tsx
function ByVisibility({ session, only }: { session: SessionHandle; only: "model" | "observer" }) {
  const entries = useView(session.timeline, { filter: (e) => e.visibility === only }, [only]);
  return <Transcript entries={entries} />;
}
```

Unchanged deps keep the one view across re-renders — no re-subscribe churn, even
if you pass a fresh `opts` object every render. A dep change closes the previous
view before subscribing the next.

`useView` is type-constrained to handles that actually have `.view`. Passing
`session.knobs` is a compile error rather than a faked projection — read those
with `useHandle`.

## Referential stability is the contract

`useSyncExternalStore` requires `getSnapshot` to return a **referentially stable**
value between changes. A `list()` that builds a fresh array on every call makes
React re-render without bound.

Every bundled handle guarantees stability: `list()` reads a folded snapshot held
in a store that re-materializes only when a frame actually folds in. Minted views
memoize their projection for the same reason.

`useHandle` **relies on** that guarantee instead of re-caching around it. A handle
that violates it surfaces immediately — React throws rather than looping, and the
render-count tests here pin the bound. The binding does not paper over a broken
store, which is the point: if it silently re-cached, a store bug in one handle
would be invisible until it cost you in production.

If you write your own handle, certify it with `runClientHandleConformance` from
[@agentick/client-core](../client-core)`/testing` before binding it here.

## API

| Export                   | Signature                                                                  |
| ------------------------ | -------------------------------------------------------------------------- |
| `AgentickProvider`       | `({ transport, options? } \| { client }) & { children }`                   |
| `useClient`              | `() => Client \| undefined`                                                |
| `useChat`                | `(options: UseChatOptions) => UseChatResult`                               |
| `useSession`             | `({ app, sessionId? }) => SessionHandle \| undefined`                      |
| `useValue`               | `<T>(source: ValueSource<T>) => T`                                         |
| `useHandle`              | `<T>(handle: ClientHandle & Enumerable<T>) => readonly T[]`                |
| `useView`                | `<T, O>(handle: ViewCapableHandle<T, O>, opts?: O, deps?) => readonly T[]` |
| `ViewCapableHandle<T,O>` | Type: `{ view(opts?: O): FilteredView<T> }` — what `useView` accepts       |

The chat types a UI renders with are re-exported from `@agentick/client`: `ChatState`,
`ChatMessage`, `ChatPart`, `ToolCallPart`, `ToolCallState`, `ToolApproval`,
`ToolCallResult`, `ChatRun`, `RunEnd`, `TurnTick`, `SpawnedChild`, `ChatStatus`,
`ChatError`, `ChatDraft`, `ChatTurn`, `ChatSendInput`.

## Patterns

**One handle, many components.** Subscribing twice costs one subscription — the
handle fans out to its listeners, so sibling components can each `useHandle` the
same handle without opening a second feed.

```tsx
function App({ session }: { session: SessionHandle }) {
  return (
    <>
      <Conversation session={session} /> {/* useHandle(session.timeline) */}
      <UnreadBadge session={session} /> {/* useHandle(session.timeline) again */}
    </>
  );
}
```

**Filter in a view, not in render.** `useView` projects once per source change and
memoizes; filtering inside a component body re-runs on every render and produces a
new array each time.

```tsx
const shown = useView(session.timeline, { filter: (e) => e.visibility === "model" }); // yes
const shown2 = useHandle(session.timeline).filter((e) => e.visibility === "model"); // works, recomputes
```

**Bring your own store.** The handles are framework-agnostic; nothing here is
required. If your app already has a message model, subscribe directly and feed it
— `session.timeline.subscribe(() => myStore.ingest(session.timeline.list()))` —
and skip this package entirely. The framework owns no client cache, so nothing
fights you for it.

## Roadmap & known gaps

- **No single-item hook.** `useHandle` returns the reactive list. A reactive
  `useItem(handle, id)` isn't shipped — call `handle.get(id)` (non-reactive) or
  derive from the list. It lands when several real consumers want it.
- **No `useConnection`.** The spec's `{ state, readiness }` hook for a connection
  banner is not shipped; read `useClient()?.readiness` and `onReadinessChange`.
- **`useValue` takes two shapes.** `ChannelView` reads with `get()`, stores with
  `snapshot()`; the rename that makes them one contract (DX-LEDGER A-14) is pending.
- **One `useSession` per session id.** The open-or-create declaration is keyed by the
  id: with two mounted for one id, the later one owns it, and unmounting that one
  withdraws it while the other is still mounted.
- **StrictMode double-mount.** `useView` mints in `useMemo` and closes in the
  effect cleanup keyed to the view. That is correct for normal mount, unmount, and
  dep change. Under React StrictMode's development-only double-invoke, a discarded
  memo can transiently retain a listener on the parent handle until the handle
  closes — bounded, development-only, and swept at handle close. Not addressed
  here to keep the binding thin.
- **`useView` has one real consumer.** `session.timeline` is the only bundled
  handle that mints views, so the hook's options type is exercised against exactly
  one shape.

## Verified by

- `src/__tests__/use-chat.spec.tsx` — over the in-process transport with a scripted
  model: the optimistic message renders `pending` while the send is held, the reply
  streams, and one assistant message remains, its streamed key equal to its committed
  key, with no duplicate key in any render; `stop()` aborts its run and the sibling's
  succeeds; under StrictMode the hook holds one store, and unmount releases it; the
  provider creates one connected client under StrictMode and closes it on unmount;
  `useValue(session.status)` follows the session to `idle`.

- `src/__tests__/use-handle.spec.tsx` — renders the current snapshot and
  re-renders on change; a stable `list()` produces exactly one render per change
  (the render-count bound the whole design hinges on); a handle that violates
  ref-stability throws rather than being masked; the `getServerSnapshot` path
  renders under `renderToStaticMarkup`; a minted `FilteredView` binds with no
  special-casing.
- `src/__tests__/use-view.spec.tsx` — renders the minted projection and re-renders
  on source change; no render loop; closes the view on unmount; re-mints and
  closes the previous view on dep change; keeps the same view across re-renders
  with unchanged deps.
- `src/__tests__/integration-with-handle.spec.tsx` — `useHandle` driving the real
  `tasksHandle` over a spy transport: mount, receive a snapshot frame, re-render
  with the folded state, with the render count still bounded.
- [@agentick/client-core](../client-core) `src/__tests__/view-source.spec.ts` —
  `filteredView.list()` is referentially stable between changes, which is what
  keeps `useView` from looping.
