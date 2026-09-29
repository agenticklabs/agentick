# Spec: chat paging in both directions

Status: proposal, 2026-09-29, `feat/site-launch` @ `e02692f5e`. Extends [`client-store.md`](client-store.md) §history and the backward paging that landed in `f52048e31`. Where this spec is silent, `client-store.md` holds.

Rule: the chat store supplies the state and verbs a UI needs to page. It does no UI work: no scrolling, no measuring, no DOM.

---

## 0. Facts from the code

| #   | Fact                                                                                                                                                                                                                                                        | Evidence                                                                                                                                                                                                                      | Consequence                                                                                                                                                                      |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | `timeline/history` takes `{ fromSeq, toSeq, limit }`. `fromSeq` pages forward and returns `nextFromSeq` (`lastSeq + 1`). Without it the read anchors at `toSeq` or the tail and returns `nextToSeq`. A cursor is present only when the page filled `limit`. | `timeline/src/wire-augment.ts:22-58`; `timeline/src/harness.ts:676-700`; `spec/src/protocol/log-store.ts:78-105`                                                                                                              | Forward pages and seeking to a seq need **no wire change**. `openAt(seq)` is two reads: `{ toSeq: seq, limit }` and `{ fromSeq: seq + 1, limit }`.                               |
| P2  | The harness flushes its write-behind buffer before it reads a page.                                                                                                                                                                                         | `timeline/src/harness.ts:682`                                                                                                                                                                                                 | A forward page with no `nextFromSeq` has reached every committed entry at read time.                                                                                             |
| P3  | Live entries carry **no seq**. The live fold merges the `timeline:command:append` requested-phase payload, which exists before the store assigns a seq.                                                                                                     | `timeline/src/client/timeline-view.ts:1-20,147-152`                                                                                                                                                                           | Seqs are known only for entries read through `history`. Rejoining live is detected by **key overlap** or an uncapped forward page, not by comparing seqs.                        |
| P4  | `seq` is per log, strictly increasing, possibly sparse, stable across `prune`. A branch copies its prefix with `append`, so the branch assigns **new** seqs.                                                                                                | `spec/src/protocol/log-store.ts:28-48`; `store/src/log-branch.ts:14-30`                                                                                                                                                       | A seq is only meaningful with its session id. A deep link is `(sessionId, seq)`. Lookups use "the greatest seq ≤ target", never an exact match.                                  |
| P5  | The handle reads pages with seq tags and discards the tags when it splices them (`page.entries.map((t) => t.entry)`).                                                                                                                                       | `timeline/src/client/timeline-handle.ts:217-223,325-336`                                                                                                                                                                      | The chat cannot compute a backward cursor from a hydrated entry today. It needs `seqOf(key)` on the handle (§3.2).                                                               |
| P6  | The handle is one contiguous window anchored at the tail: hydration, `loadOlder` at the head, the live fold and reconnect `fillGap` at the tail. It is shared by every consumer of `session.timeline`.                                                      | `timeline/src/client/timeline-handle.ts:186-290`                                                                                                                                                                              | A window that does not reach live cannot live in the handle without breaking other consumers. The detached range is chat state (§2.4).                                           |
| P7  | The chat's history window is `{ floor, more }`: it shows from `floor` to the end of the handle's list. It pages older only, through `session.timeline.loadOlder`. `firstWholeIndex` hides a head run whose tick 1 is unread.                                | `client/src/chat/history-window.ts`; `create-chat.ts:505-550`                                                                                                                                                                 | Forward paging needs a ceiling, a forward cursor, and the mirror of `firstWholeIndex` for a tail run whose last ticks are unread.                                                |
| P8  | Compaction appends its summary. It never rewrites the log.                                                                                                                                                                                                  | `timeline/src/harness.ts:984`                                                                                                                                                                                                 | Seqs survive compaction. Paging back through a compacted range shows the original messages; `include` decides whether the summary shows.                                         |
| P9  | Knowify pages one way today: `kInfiniteScroll [hasMore] [loading] (loadMore)` on a `column-reverse` container. The directive already supports `direction="down"`. Its history search returns `{ sessionId, messageId, seq }` per hit.                       | nx-knowify `libs/ui/src/components/chat/chat-container/chat-container.component.ts:109-125`; `libs/ui/src/directives/infinite-scroll/infinite-scroll.directive.ts:38-50`; `apps/assistant-api/src/v2/history-search.ts:55-63` | Per-direction `hasOlder`/`hasNewer` and loading flags bind directly to two sentinels. Seq is the address a real search produces, so `openAt({ seq })` covers the first consumer. |
| P10 | Knowify's `libs/ernesto-client/README.md:353-357` says history is forward-only, with no `toSeq`. That is stale: `toSeq` and tail-anchored reads exist (P1).                                                                                                 | —                                                                                                                                                                                                                             | Fix the README the next time Knowify is updated.                                                                                                                                 |

---

## 1. Use cases

| Case                               | Verbs                                                      | What the UI binds                                                                                                |
| ---------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| U1 Open at a search hit            | `openAt({ seq })`                                          | Scroll `history.target` into view when it renders. Bottom sentinel `[hasMore]="hasNewer"`.                       |
| U2 Deep link on first load         | `createChat(…, { openAt: { seq } })`                       | Same as U1, with no flash of the tail first.                                                                     |
| U3 "Where I left off"              | `openAt({ seq })` with a seq the server stored             | Same as U1. The seq comes from a server-side read receipt, not from the client (Q2).                             |
| U4 Scroll down from an opened spot | `loadNewer()`                                              | `anchor` for scroll preservation (needed in `column-reverse`, where appending at the bottom moves the viewport). |
| U5 Rejoin live                     | `loadNewer()` until `hasNewer` is false, or `openLatest()` | "N new messages" badge from `history.arrived`; a "jump to latest" button shown while `hasNewer`.                 |
| U6 Send while detached             | `send()`                                                   | Nothing: `send` rejoins live first, so the pending message is visible.                                           |
| U7 Bounded window                  | none in v1 (Q3)                                            | —                                                                                                                |

---

## 2. API

### 2.1 Store (`@agentick/client`)

```ts
export interface ChatOptions {
  // …existing
  /** Place the first page around this entry instead of at the tail. */
  readonly openAt?: ChatPosition;
}

export type ChatPosition = { readonly seq: number };

export interface Chat {
  // …existing
  /** Reveal `limit` (default `pageSize`) more messages above the oldest shown. A call while an older page loads joins it. */
  loadOlder(limit?: number): Promise<void>;
  /** Reveal `limit` (default `pageSize`) more messages below the newest shown. Resolves at once when the window ends at live. */
  loadNewer(limit?: number): Promise<void>;
  /** Replace the window with `pageSize` messages before and after the message holding `position`. Supersedes any page in flight. */
  openAt(position: ChatPosition): Promise<void>;
  /** Replace the window with the last `pageSize` messages, joined to live. */
  openLatest(): Promise<void>;
}

export interface ChatHistory {
  readonly status: "idle" | "loading" | "live" | "failed";
  /** False once the log's first message is shown. A failed page never clears it. */
  readonly hasOlder: boolean;
  /** True while the window ends before live. Live appends then count in `arrived` instead of showing. */
  readonly hasNewer: boolean;
  readonly loadingOlder: boolean;
  readonly loadingNewer: boolean;
  /** The edge key when the latest `loadOlder` or `loadNewer` began: hold it in place to keep the scroll position. */
  readonly anchor: string | undefined;
  /** The key of the message `openAt` placed. Cleared by the next `openAt` or `openLatest`. */
  readonly target: string | undefined;
  /** Messages committed on the live tail since the window left live. 0 while `hasNewer` is false. */
  readonly arrived: number;
}
```

A two-sentinel UI:

```tsx
const chat = useChat({ app: "support", sessionId, openAt: hit && { seq: hit.seq } });
const { messages, history, loadOlder, loadNewer, openLatest } = chat;

<Sentinel when={history.hasOlder && !history.loadingOlder} onVisible={() => loadOlder()} />;
{
  messages.map((m) => <Message key={m.key} message={m} focused={m.key === history.target} />);
}
<Sentinel when={history.hasNewer && !history.loadingNewer} onVisible={() => loadNewer()} />;
{
  history.hasNewer && (
    <button onClick={() => openLatest()}>
      {history.arrived > 0 ? `${history.arrived} new messages` : "Jump to latest"}
    </button>
  );
}
```

### 2.2 Each piece, challenged

| Piece                     | Keep? | Why                                                                                                                                                                                                                                                            |
| ------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `loadNewer(limit?)`       | v1    | The mirror of `loadOlder`: same `pageSize`, message units, never splits a run. Without it an opened window is a dead end.                                                                                                                                      |
| `openAt({ seq })`         | v1    | Search and deep links need it (P9). The object form leaves room for `{ key }` (Q1) without an overload on `string \| number`.                                                                                                                                  |
| `ChatOptions.openAt`      | v1    | Calling `openAt` in an effect after mount shows the tail first, then swaps. The option makes the first placement the slice.                                                                                                                                    |
| `openLatest()`            | v1    | Rejoining by calling `loadNewer` repeatedly is O(distance). Named for what the store does, not `jumpToLatest`, which describes a scroll.                                                                                                                       |
| `hasOlder` / `hasNewer`   | v1    | Replace `done`. Positive booleans bind straight to an infinite-scroll `hasMore` input (P9). `atLive` is `!hasNewer`; a second field would say the same thing.                                                                                                  |
| `loadingNewer`            | v1    | Each sentinel needs its own `loading`.                                                                                                                                                                                                                         |
| `anchor` for `loadNewer`  | v1    | In a `column-reverse` list, appending at the bottom moves the viewport, so the UI needs the key to hold. Same field and meaning as for `loadOlder`: the edge key when the page began, published with the loading flag so the UI can measure before the change. |
| `target`                  | v1    | The UI passed a seq and cannot know which message holds it: a seq may name a tool result folded into a run, a hidden entry, or a pruned one. Only the store can map it.                                                                                        |
| `arrived`                 | v1    | Without it a detached UI cannot tell that anything happened. It costs one count over messages the store already composes.                                                                                                                                      |
| `send()` rejoins live     | v1    | The pending message and the run overlay render at the live end. Sending while detached would otherwise show nothing. This is state, not scrolling.                                                                                                             |
| `maxMessages` eviction    | later | The DOM cost is the UI's problem and virtualization solves it. Memory is small per message. Eviction also has to bound the handle, which holds hydration and live (Q3).                                                                                        |
| `openAt({ key })`         | later | Needs a server lookup from key to seq (Q1). Search already returns seqs.                                                                                                                                                                                       |
| `ChatMessage.seq`         | later | Unknown for live entries (P3). "Copy link to message" is the only consumer (Q2).                                                                                                                                                                               |
| `{ before, after }` sizes | later | `pageSize` each side fills a viewport. Add when a UI needs asymmetric placement.                                                                                                                                                                               |

### 2.3 Bindings

React `useChat` and Angular `injectChat` gain `loadNewer`, `openAt`, `openLatest`, and the `openAt` option. Both already forward `history` whole. `use-chat.ts:79-97` and `inject-chat.ts:41-55` each write the initial `history` literal by hand. Export one `initialChatHistory` from `@agentick/client` and have both import it, so a new field is added in one place.

Angular: `openAt` is read at bind time, like the other non-key options (`inject-chat.ts:82-88`). A new `openAt` value on a bound chat does nothing; the caller calls `chat.openAt()`.

### 2.4 Window model

The chat owns one contiguous, seq-tagged range of the durable log and both of its cursors. The handle supplies the live tail.

```ts
interface Range {
  readonly entries: readonly SeqTagged<TimelineEntry>[];
  /** Next `toSeq` for an older page; undefined at the log's head. */
  readonly toSeq: number | undefined;
  /** Next `fromSeq` for a newer page; undefined once the range is joined to live. */
  readonly fromSeq: number | undefined;
}

// attached (fromSeq === undefined): compose(merge(range.entries, handle.list()), overlay)
// detached:                          compose(range.entries, { asks })
```

- **Attached** is today's behavior. `loadOlder` reads `history({ toSeq, limit })` itself instead of calling `handle.loadOlder`. The first `toSeq` comes from `handle.seqOf(oldest hydrated key) - 1` (§3.2). The chat has one paging path in both modes, and it no longer grows the shared handle window.
- **Detached** shows only the range. The run overlay and pending messages belong at the live end, so they are left out. `streaming` is `undefined` while detached; `status` still reports the session's state; `asks` still lists every ask.
- **Rejoin**: a forward page that is uncapped (no `nextFromSeq`, P2) or that contains a key already in `handle.list()` makes the range and the handle window one contiguous span. Set `fromSeq` to undefined and merge by key with `mergeTimelineEntries`. Rejoin waits for `handle.hydration.status === "live"`: before the live subscription is acknowledged, an uncapped page and the live fold can leave a gap between them.
- `HistoryWindow` gains `ceiling` and `moreNewer`, and `reveal` returns `end` and `neededNewer`, alongside the existing `start` and `needed`.

Rejected: putting the detached range in the timeline handle. The handle window is shared by every `session.timeline` consumer (P6). Detaching it for one chat would detach it for all of them, and the live fold would have to buffer instead of merge.

---

## 3. Wire and timeline support

### 3.1 Already supported

| Need                        | Read                                                                    |
| --------------------------- | ----------------------------------------------------------------------- |
| Older page                  | `{ toSeq: range.toSeq, limit }` → `nextToSeq`                           |
| Newer page                  | `{ fromSeq: range.fromSeq, limit }` → `nextFromSeq`, absent at the tail |
| Seek, the part at or before | `{ toSeq: seq, limit }`                                                 |
| Seek, the part after        | `{ fromSeq: seq + 1, limit }`, issued in parallel with the one above    |
| Latest                      | `{ limit }`, or the hydrated handle window with no read                 |

`limit` is in entries. The chat reads `needed * ENTRIES_READ_PER_MESSAGE` (`create-chat.ts:60`) and loops until the message count is met, exactly as `readHistory` does now.

### 3.2 Missing

| Gap                                        | Change                                                                                                                                                                       | Size   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Seq of a hydrated or gap-filled entry (P5) | `TimelineHandle.seqOf(key): number \| undefined`. The handle keeps the tags of every page it merges (hydration, `fillGap`, `loadOlder`). Live-only entries return undefined. | ~8 LOC |
| `history()` on a deleted session           | `readPage` maps `SessionNotFoundError` to an empty page (`timeline-handle.ts:204-205`); `history()` does not. The chat should get the same answer from both.                 | ~3 LOC |
| Key → seq (Q1)                             | Not v1.                                                                                                                                                                      | —      |

### 3.3 Seq → message

The target message is the one that folds the entry with the **greatest seq ≤ target** that `include` keeps:

- A tick entry or a tool result belongs to its run, so the target is the run's key (`executionId#firstTick`).
- An entry hidden by `include` (system, `visibility: "log"`) moves the target to the nearest earlier kept entry. If there is none, the first message after it is the target.
- A seq that was pruned, or never existed because seqs are sparse, resolves the same way.
- A target seq below the log's first entry resolves to the first message. One above the last entry opens latest.

The chat keeps the seq tags of its own range, so this mapping needs no round trip.

---

## 4. Edge cases

| Case                                         | Behavior                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Opening inside a finished run                | The backward read may start mid-run. `firstWholeIndex` hides it and the loop reads older entries until tick 1 is present (existing rule).                                                                                                                                       |
| A run crosses the lower edge of a newer page | Mirror rule `lastWholeIndex`: while detached, the last message is hidden if it is a run with no boundary and nothing follows it in the range. The loop reads forward until the boundary or a later message arrives. At live the rule does not apply: an open run there is live. |
| A run with no boundary ever (crash)          | S2 (`client-store.md`) appends an `aborted` boundary on reopen. A run that still has none is released by the next message after it, so paging cannot stall on it.                                                                                                               |
| Opening near live while a run streams        | If the forward read is uncapped, the chat rejoins at once and the overlay shows. Otherwise the run counts in `arrived`, `status` is `streaming`, and `streaming` is undefined.                                                                                                  |
| A tool approval on a run outside the window  | `asks` still lists it, and its tool-call part is not rendered. A UI that shows approvals only inline must `openLatest()` when `asks` is non-empty. This is documented, not solved in the store.                                                                                 |
| `openAt` while a page is in flight           | A generation counter supersedes it. A late page from the previous generation is dropped, and so is its `anchor`.                                                                                                                                                                |
| `loadOlder` and `loadNewer` together         | Allowed: they extend opposite ends with independent cursors. Each joins its own in-flight call.                                                                                                                                                                                 |
| Compaction                                   | No effect on seqs or on the range (P8). A summary appended after detaching counts in `arrived` if `include` keeps it.                                                                                                                                                           |
| Branching                                    | A branch is another session with its own seqs (P4). A position is valid only for the session it came from. The chat cannot detect a foreign seq; §3.3 resolves it to some message. The caller owns `(sessionId, seq)`.                                                          |
| Prune below the range                        | The next `loadOlder` returns fewer or no entries, and `hasOlder` clears when the head is reached. Cursors remain valid (P4).                                                                                                                                                    |
| Reconnect while detached                     | The range is durable history and does not change. The handle refills its live window with `fillGap`. `arrived` recounts against the handle window. A page in flight rejects with a `history` error; its cursor is unchanged, so a retry continues.                              |
| Reconnect while attached                     | Unchanged: `fillGap` merges into the handle, and the chat composes over it.                                                                                                                                                                                                     |
| Two tabs                                     | Two stores and two windows, independent. The durable log is the only shared thing.                                                                                                                                                                                              |
| Two components on one store in one tab       | `createChat` shares one store per `(source, sessionId)`, so they share one window. `openAt` from one moves both (Q4).                                                                                                                                                           |

---

## 5. Tests

`client/src/chat/__tests__/history-paging.spec.ts`. The `loggedSession` double gains a seq-tagged `history()` over the same log.

- `openAt places pageSize messages before and after the target and sets target`
- `openAt on a tool-result seq targets its run`
- `openAt on a hidden or pruned seq targets the nearest earlier message`
- `openAt below the log's first entry targets the first message; above the last opens latest`
- `ChatOptions.openAt: no snapshot shows the tail before the slice`
- `loadNewer adds one page of messages below the newest shown`
- `loadNewer counts messages, not entries, across tool-heavy runs`
- `a newer page ending mid-run never shows the partial run; it lands whole`
- `an uncapped newer page rejoins live: hasNewer false, overlay and pending shown`
- `a newer page overlapping the handle window rejoins live, with each key once`
- `rejoin waits for hydration live`
- `live appends while detached count in arrived and are not shown`
- `openLatest clears target and arrived, and shows the tail`
- `send while detached rejoins live and shows the pending message`
- `openAt supersedes an in-flight page; the late page is dropped`
- `loadOlder and loadNewer run together; each joins its own call`
- `anchor names the last message when loadNewer began`
- `a failed newer page leaves hasNewer and the cursor unchanged, and a retry completes it`
- `attached loadOlder reads history from seqOf(oldest hydrated key)` (the existing paging tests keep passing on the new path)
- Existing tests renamed: `done` → `hasOlder`.

`timeline/src/client/__tests__/timeline-handle.spec.ts`:

- `seqOf returns the tag of a hydrated, gap-filled, or loadOlder entry, and undefined for a live-only entry`
- `history on a deleted session returns an empty page`

End to end, `client/src/chat/__tests__/chat-e2e.spec.ts`, over the real gateway and the in-process transport:

- `open at a seq mid-history, page forward to live while a run commits, and see each key once with the run whole`
- `reconnect while detached, then page forward: no gap and no duplicate`

Bindings: `useChat` and `injectChat` expose `loadNewer`, `openAt`, `openLatest` and forward the `openAt` option (one test each).

---

## 6. Open questions

| #   | Question                                                                              | Recommendation                                                                                                                                                                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | `openAt({ key })` for links built from a message id                                   | Later. Add a `timeline/locate { messageId } → { seq } \| null` wire command backed by an optional `LogStore.locate?` (Postgres already indexes message ids; Knowify's rows carry `seq`). Keep it off `LogHistoryOptions` so the store port's window stays seq-only. Moderate confidence it is needed before v2.0. |
| Q2  | Where "where I left off" and "copy link" get a seq, given live entries have none (P3) | "Where I left off" is a server read receipt that records the seq where it is known (Knowify's `seen/mark` returns only `seenAt`). "Copy link" waits for Q1 or for append events that carry seqs after the flush. Do not add `ChatMessage.seq` while it is undefined for the newest messages.                      |
| Q3  | Bounded window (`maxMessages`) with eviction                                          | Later. Only memory justifies it, and the handle window is unbounded too. When it lands, evicting at the bottom is what detaches an attached window. It then reuses `fromSeq`, `hasNewer`, and `arrived` without new state.                                                                                        |
| Q4  | Shared window across consumers of one store                                           | Keep it shared in v1: one chat per session per UI. If a second independent viewer appears (a sidebar and a main panel), give it its own store key rather than per-subscriber windows.                                                                                                                             |
| Q5  | Should `arrived` count runs from another tab tick by tick?                            | Count messages, as they compose. A run adds 1 when its first tick commits, not 1 per tick.                                                                                                                                                                                                                        |
| Q6  | Should `loadNewer` at live be an error?                                               | No. It resolves at once, like `loadOlder` at the head. Sentinels fire late, and a rejected call would be noise.                                                                                                                                                                                                   |
