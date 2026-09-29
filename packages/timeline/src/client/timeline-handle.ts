/**
 * `timelineHandle` — the client-side timeline resource handle, on the unified
 * `ClientHandle` contract.
 * The re-home of the free {@link timelineView} factory as the `session.timeline`
 * sub-handle — the factory stays exported as the IMPL; this is the
 * blessed path over it.
 *
 * The timeline handle is nouns + verbs over one session's conversation window:
 *   - CORE — `subscribe(cb)` (the zero-arg store contract) + `close()`.
 *   - {@link Enumerable} — `list()` is the current window (`readonly
 *     TimelineEntry[]`), `get(id)` looks a message entry up by `message.id`.
 *   - WINDOW verbs (LOCAL view mutations — no visual distinction from wire
 *     verbs): `seed` (replace the window — the hydration line),
 *     `prepend` (older history at the HEAD), `append` (optimistic/manual at the
 *     TAIL), `clear` (reset to empty).
 *   - READ RPC — `history({ fromSeq, toSeq, limit })` over the grant-gated
 *     `timeline/history` command: one cursored page of durable history,
 *     seq-tagged, no view mutation. `loadOlder(limit?)` is its stateful sugar —
 *     it opens on the log's TAIL, walks BACKWARD by `toSeq`, and splices each
 *     page at the HEAD.
 *
 * ## Two postures (both first-class)
 *
 * - **Posture A — the handle IS your state**: bind a UI directly to
 *   `list()`/`subscribe()`; the quick-app path.
 * - **Posture B — the handle FEEDS your state**: the handle is a typed
 *   subscription into YOUR message model —
 *   `subscribe(() => myStore.ingest(handle.list().map(toMyMessage)))`. Our window
 *   is optional; your shape is the truth (the no-client-cache bright line).
 *
 * ## Scroll-back is TAIL-ANCHORED
 *
 * `loadOlder` is the scroll-up affordance, so it reads the way scroll-up moves:
 * the first call takes the log's LAST `limit` entries (a bare `limit` is the
 * port's tail read), and each later call carries the previous page's `nextToSeq`
 * to take the `limit` entries BELOW it. Every page prepends at the HEAD, so page
 * two lands above page one and the window accumulates in log order without the
 * app holding a mirrored copy or re-seeding.
 *
 * ## Self-hydrating
 *
 * The first `subscribe` opens the live tail, waits for its acknowledgement, then
 * reads the log's last `hydrate` entries and merges them under the tail — live
 * first, so nothing committed in between is missed; the overlap collapses by key.
 * After every reconnect handshake the handle re-reads backward from the log's
 * tail until a page reaches a key it already holds, filling what the drop missed.
 * `hydration` reports the progress.
 *
 * @verifiedBy packages/timeline/src/client/__tests__/timeline-handle.spec.ts
 * @verifiedBy packages/timeline/src/client/__tests__/timeline-handle.conformance.spec.ts
 * @verifiedBy packages/transport-in-process/src/__tests__/timeline-history-e2e.spec.ts
 */

import {
  filteredView,
  type ClientHandle,
  type Enumerable,
  type FilteredView,
} from "@agentick/client-core";
import {
  SessionNotFoundError,
  type ClientProtocol,
  type ClientTransport,
  type TimelineEntry,
  type Unsubscribe,
} from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";

// Types the `timeline/history` wire row for `transport.request` — type-only, so
// the client bundle pulls no harness runtime.
import type { TimelineHistoryInput, TimelineHistoryPage } from "../wire-augment.js";
import { timelineEntryKey, timelineView, type TimelineViewOptions } from "./timeline-view.js";

/**
 * Command client for the timeline handle: the read (`subscribe`) surface the
 * window folds PLUS `request` for the `timeline/history` read. A superset of
 * {@link import("./timeline-view.js").TimelineClient}.
 */
export interface TimelineCommandClient {
  readonly transport: Pick<ClientTransport, "subscribe" | "request">;
  /** Present on a real client: drives the reconnect re-read. */
  readonly readiness?: ClientProtocol["readiness"];
  readonly onReadinessChange?: ClientProtocol["onReadinessChange"];
}

export interface TimelineHandleOptions extends Omit<TimelineViewOptions, "initial"> {
  /** Entries read on first subscribe and per reconnect page. Default 50; `false` skips hydration. */
  readonly hydrate?: number | false;
}

export interface TimelineHydration {
  readonly status: "idle" | "loading" | "live" | "failed";
  readonly error?: unknown;
}

/** Options for a minted timeline view — `filter` only. */
export interface TimelineViewOpts {
  /**
   * Keep predicate applied to the shared window — e.g.
   * `(e) => e.visibility === "model"`. Omit → mirror the full window.
   */
  readonly filter?: (entry: TimelineEntry) => boolean;
}

/** The page `loadOlder` spliced, plus whether the log head has been reached. */
export interface LoadOlderResult {
  /** The older entries just read (and prepended). Empty when nothing remained. */
  readonly entries: readonly TimelineEntry[];
  /** `true` once the read reached the HEAD of the durable log (no older pages). */
  readonly done: boolean;
}

/**
 * The timeline resource handle: the {@link Enumerable} window (`list`/`get`) +
 * the store-contract `subscribe` + the window verbs + the `loadOlder` read.
 * A plain structural shape (floors, not ceilings) — it MAY carry more.
 */
export interface TimelineHandle extends ClientHandle, Enumerable<TimelineEntry> {
  /** The current window as a bounded snapshot (ref-stable between changes). */
  list(): readonly TimelineEntry[];
  /** Look a MESSAGE entry up by `message.id`; `undefined` when absent. */
  get(id: string): TimelineEntry | undefined;
  /** Replace the window with `entries` (server-hydrated history — the seed line). */
  seed(entries: readonly TimelineEntry[]): void;
  /** Splice OLDER `entries` at the HEAD (scroll-back over history you loaded). */
  prepend(entries: readonly TimelineEntry[]): void;
  /** Splice `entries` at the TAIL (optimistic overlay / manual insert). */
  append(entries: readonly TimelineEntry[]): void;
  /** Reset the window to empty (local view reset; the live fold keeps tailing). */
  clear(): void;
  /**
   * Read ONE cursored page of durable history over the grant-gated
   * `timeline/history` command — seq-tagged rows plus the cursor that continues
   * the direction you asked in (`nextFromSeq` forward, `nextToSeq` backward;
   * absent once the log runs out that way). `{ limit: n }` alone is the log's
   * LAST `n`. Stateless and view-neutral: it splices nothing, so an app whose
   * message model is the truth (Posture B) pages straight into its own store.
   *
   * Requires a grant on the `timeline:history` scope, and reads only the session
   * this handle is bound to (the same-principal target rule).
   */
  history(options?: TimelineHistoryInput): Promise<TimelineHistoryPage>;
  /**
   * Scroll-back sugar over {@link history}: read the next OLDER page and splice
   * it at the HEAD of the window. The first call reads the log's last `limit`
   * entries; each later call walks down by the previous page's `nextToSeq`.
   * Resolves `{ entries, done }`, and is a no-op once `done` (the log's head).
   * `limit` defaults to the `hydrate` page (50).
   */
  loadOlder(limit?: number): Promise<LoadOlderResult>;
  /**
   * Mint an ADDITIONAL concurrent view over the SAME window — a
   * filtered projection sharing this handle's ONE wire subscription (no second
   * `subscribe`). The minted view closes independently; closing the handle closes
   * it too. Opts: `filter` only (window ops stay on the handle).
   */
  view(opts?: TimelineViewOpts): FilteredView<TimelineEntry>;
  /** Where self-hydration stands; changes notify `subscribe`. */
  readonly hydration: TimelineHydration;
  /** The window reaches the log's head: hydration or `loadOlder` read its first entry. */
  readonly done: boolean;
  /** Tear down the underlying timeline subscription (and every minted view). */
  close(): void;
}

const idOf = (entry: TimelineEntry): string | undefined =>
  entry.kind === "message" ? entry.message.id : undefined;

const DEFAULT_HYDRATE = 50;

/**
 * Open a live timeline handle over `session`. Tails live, hydrates itself on
 * first subscribe, and pages durable history via `loadOlder`.
 */
export function timelineHandle(
  client: TimelineCommandClient,
  sessionId: string,
  options?: TimelineHandleOptions,
): TimelineHandle {
  const view = timelineView(client, sessionId, options);
  const pageSize = options?.hydrate === false ? undefined : (options?.hydrate ?? DEFAULT_HYDRATE);
  const olderPage = pageSize ?? DEFAULT_HYDRATE;

  let toSeq: number | undefined;
  let done = false;
  let hydration: TimelineHydration = { status: "idle" };
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const setHydration = (next: TimelineHydration) => {
    hydration = next;
    notify();
  };

  const readPage = async (bound: number | undefined, limit: number | undefined) => {
    try {
      return (
        (await client.transport.request("timeline/history", {
          sessionId,
          ...omitUndefined({ toSeq: bound, limit }),
        })) ?? { entries: [] }
      );
    } catch (error) {
      if (error instanceof SessionNotFoundError) return { entries: [] };
      throw error;
    }
  };

  let hydrating: Promise<void> | undefined;
  const hydrate = () => (hydrating ??= runHydration().finally(() => (hydrating = undefined)));
  const runHydration = async () => {
    if (pageSize === undefined) return;
    setHydration({ status: "loading" });
    try {
      await view.opened;
      const page = await readPage(undefined, pageSize);
      toSeq = page.nextToSeq;
      done = page.nextToSeq === undefined;
      view.merge(
        page.entries.map((tagged) => tagged.entry),
        "head",
      );
      setHydration({ status: "live" });
    } catch (error) {
      setHydration({ status: "failed", error });
    }
  };

  const fillGap = async () => {
    if (pageSize === undefined) return;
    const held = new Set(view.get().map(timelineEntryKey));
    const missed: TimelineEntry[] = [];
    let bound: number | undefined;
    try {
      for (;;) {
        const page = await readPage(bound, pageSize);
        const entries = page.entries.map((tagged) => tagged.entry);
        missed.unshift(...entries);
        if (entries.some((entry) => held.has(timelineEntryKey(entry)))) break;
        if (page.nextToSeq === undefined) break;
        bound = page.nextToSeq;
      }
    } catch {
      return;
    }
    view.merge(missed, "tail");
  };

  const onReady = () => {
    if (hydration.status === "live") void fillGap();
    else if (hydration.status === "failed") void hydrate();
  };
  let dropped = client.readiness !== undefined && client.readiness !== "ready";
  const stopWatchingReadiness = client.onReadinessChange?.((readiness) => {
    if (readiness !== "ready") {
      dropped = true;
      return;
    }
    if (!dropped) return;
    dropped = false;
    onReady();
  });

  const minted = new Set<FilteredView<TimelineEntry>>();
  const source = {
    list: () => view.get(),
    subscribe: (cb: () => void): Unsubscribe => view.subscribe(() => cb()),
  };

  return {
    list: () => view.get(),
    get: (id) => view.get().find((e) => idOf(e) === id),
    get hydration() {
      return hydration;
    },
    get done() {
      return done;
    },
    subscribe: (cb: () => void): Unsubscribe => {
      listeners.add(cb);
      const off = view.subscribe(() => cb());
      if (hydration.status === "idle") void hydrate();
      return () => {
        listeners.delete(cb);
        off();
      };
    },
    view: (opts) => {
      const projection = filteredView(source, opts ?? {}, idOf);
      const tracked: FilteredView<TimelineEntry> = {
        list: projection.list,
        get: projection.get,
        subscribe: projection.subscribe,
        close: () => {
          projection.close();
          minted.delete(tracked);
        },
      };
      minted.add(tracked);
      return tracked;
    },
    close: () => {
      stopWatchingReadiness?.();
      listeners.clear();
      for (const v of [...minted]) v.close();
      view.close();
    },
    seed: (entries) => {
      view.clear();
      view.append(entries);
    },
    prepend: (entries) => view.prepend(entries),
    append: (entries) => view.append(entries),
    clear: () => view.clear(),
    history: async (options) =>
      (await client.transport.request("timeline/history", {
        sessionId,
        ...omitUndefined({
          fromSeq: options?.fromSeq,
          toSeq: options?.toSeq,
          limit: options?.limit,
        }),
      })) ?? { entries: [] },
    loadOlder: async (limit = olderPage) => {
      await hydrating;
      if (done) return { entries: [], done: true };
      const res = await client.transport.request("timeline/history", {
        sessionId,
        ...omitUndefined({ toSeq }),
        limit,
      });
      const page = res?.entries?.map((e) => e.entry) ?? [];
      toSeq = res?.nextToSeq;
      done = res?.nextToSeq === undefined;
      view.prepend(page);
      return { entries: page, done };
    },
  };
}
