/**
 * `timelineView` — the client-side reactive WINDOW over a session's timeline.
 *
 * The client timeline is `fold(session event stream)` — NOT a bespoke channel,
 * NOT a read RPC. Every `timeline.append(...)` runs through the harness command
 * path and emits a `timeline:command:append` lifecycle whose
 * `requested`-phase envelope carries the appended entries as `envelope.payload`
 * ({@link TimelineAppendInput} `{ entries }`). `timelineView` selects exactly
 * those envelopes (via `timelineEventQuery()`) and folds their entries onto a
 * growing `readonly TimelineEntry[]`.
 *
 * On top of that live fold it exposes a MUTABLE WINDOW keyed by
 * {@link timelineEntryKey}: every write — the live fold, `prepend` (older history
 * at the HEAD), `append` (a manual insert at the TAIL), hydration and the
 * reconnect re-read — goes through one {@link TimelineView.merge}. The window
 * holds at most one entry per key; a key already present is replaced in place,
 * never moved.
 *
 * @verifiedBy packages/timeline/src/client/__tests__/timeline-view.spec.ts
 */

import { liveStore } from "@agentick/client-core";
import type {
  ChannelView,
  ClientTransport,
  Cursor,
  SubscriptionScope,
  TimelineAppendInput,
  TimelineEntry,
} from "@agentick/spec";
import { timelineEventQuery } from "@agentick/spec";

/**
 * Read surface for the timeline client façade: `timelineView` folds the
 * timeline append events and only needs `transport.subscribe`.
 */
export interface TimelineClient {
  readonly transport: Pick<ClientTransport, "subscribe">;
}

export interface TimelineViewOptions {
  /**
   * Server-hydrated history to seed the fold (the AI-SDK `initialMessages`
   * pattern) — e.g. loaded server-side from `LogStore.history`.
   */
  readonly initial?: readonly TimelineEntry[];
  /**
   * Resume the live tail from AFTER the seeded history so appends are not
   * double-counted. Omit → tail from the current position (no replay).
   */
  readonly fromCursor?: Cursor;
  /**
   * Optional visibility filter — return `true` to keep an entry. Applied to the
   * live fold AND to `prepend`/`append` so the window stays consistent. Default:
   * surface all (`model` / `observer` / `log`).
   */
  readonly visibility?: (entry: TimelineEntry) => boolean;
}

/** The window's identity for an entry: `message.id`, or `boundary:<executionId>`. */
export function timelineEntryKey(entry: TimelineEntry): string {
  return entry.kind === "message" ? entry.message.id : `boundary:${entry.boundary.executionId}`;
}

/**
 * `incoming` merged into `window`: a present key is replaced in place, the rest
 * are spliced at `at` in their own order. Returns `window` itself when nothing
 * changed.
 */
export function mergeTimelineEntries(
  window: readonly TimelineEntry[],
  incoming: readonly TimelineEntry[],
  at: "head" | "tail",
): readonly TimelineEntry[] {
  if (incoming.length === 0) return window;
  const positions = new Map(window.map((entry, index) => [timelineEntryKey(entry), index]));
  const next = [...window];
  const added = new Map<string, TimelineEntry>();
  let changed = false;
  for (const entry of incoming) {
    const key = timelineEntryKey(entry);
    const index = positions.get(key);
    if (index === undefined) {
      added.set(key, entry);
      changed = true;
    } else if (next[index] !== entry) {
      next[index] = entry;
      changed = true;
    }
  }
  if (!changed) return window;
  const fresh = [...added.values()];
  return at === "head" ? [...fresh, ...next] : [...next, ...fresh];
}

/**
 * A live WINDOW over a session's timeline: a {@link ChannelView} of the folded
 * `readonly TimelineEntry[]` plus the keyed splices.
 */
export interface TimelineView extends ChannelView<readonly TimelineEntry[], TimelineAppendInput> {
  /** Resolves once the live subscription is acknowledged; rejects if it was refused. */
  readonly opened: Promise<void>;
  /**
   * Merge `entries` into the window by {@link timelineEntryKey}: present keys are
   * replaced in place, new ones spliced at `at`. A merge that changes nothing
   * keeps the same array and does not notify.
   */
  merge(entries: readonly TimelineEntry[], at: "head" | "tail"): void;
  /** `merge(entries, "head")` — older history. */
  prepend(entries: readonly TimelineEntry[]): void;
  /** `merge(entries, "tail")` — a manual insert. */
  append(entries: readonly TimelineEntry[]): void;
  /** Reset the local window to empty; the live fold keeps tailing. */
  clear(): void;
}

/**
 * Open a live window on `session`. Seeds from `options.initial`, then merges
 * every `timeline:command:append` requested-phase envelope's entries at the
 * TAIL. The change feed (`onChange`) delivers each raw {@link TimelineAppendInput}
 * the live fold sees; imperative merges notify the STATE feed only.
 */
export function timelineView(
  client: TimelineClient,
  sessionId: string,
  options?: TimelineViewOptions,
): TimelineView {
  const scope: SubscriptionScope = { kind: "session", id: sessionId };
  const visibility = options?.visibility;
  const keep = (entries: readonly TimelineEntry[]): readonly TimelineEntry[] =>
    visibility ? entries.filter(visibility) : entries;

  const subscription = client.transport.subscribe(scope, timelineEventQuery(), options?.fromCursor);
  const store = liveStore<readonly TimelineEntry[], TimelineAppendInput>(
    mergeTimelineEntries([], keep(options?.initial ?? []), "tail"),
    () => void subscription.close(),
  );
  const merge = (
    entries: readonly TimelineEntry[],
    at: "head" | "tail",
    frame?: TimelineAppendInput,
  ) => {
    const next = mergeTimelineEntries(store.get(), keep(entries), at);
    if (next !== store.get()) store.set(next, frame);
  };

  void (async () => {
    for await (const frame of subscription) {
      if (store.closed) return;
      const append = frame.envelope.payload as TimelineAppendInput | undefined;
      if (append !== undefined) merge(append.entries, "tail", append);
    }
  })().catch(() => {
    // A refused or unresurrected subscription ends with its reason; the held
    // window stays readable and `status` reports `"closed"`.
    // TODO(dead-feed-notify): `liveStore.close()` clears its listeners without notifying them.
    store.close();
  });

  return {
    opened: subscription.opened,
    get: () => store.get(),
    subscribe: (listener) => store.subscribe(listener),
    onChange: (listener) => store.onChange(listener),
    get status() {
      return store.status;
    },
    close: () => store.close(),
    merge: (entries, at) => merge(entries, at),
    prepend: (entries) => merge(entries, "head"),
    append: (entries) => merge(entries, "tail"),
    clear(): void {
      store.set([]);
    },
  };
}
