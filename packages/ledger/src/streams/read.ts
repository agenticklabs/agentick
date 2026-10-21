import {
  LedgerCursorStale,
  type Cursor,
  type Entry,
  type Hash,
  type Ledger,
  type Partition,
  type Seq,
  type StreamName,
} from "../contract.js";
import { isLedgerEntry, type Event, type EventDefs, type StreamType } from "./events.js";
import type { Fold } from "./fold.js";
import { load } from "./load.js";

/** An event of one stream, or the mark where the stream's history was archived. */
export type HistoryItem<D extends EventDefs> =
  | { readonly kind: "event"; readonly event: Event<D> }
  | { readonly kind: "archived"; readonly lowWater: Seq; readonly anchor: Hash };

/** One stream's retained events from `from` to the head, decoded. Ends at the head. */
export async function* history<D extends EventDefs>(
  ledger: Ledger,
  events: StreamType<D>,
  stream: StreamName,
  options: { readonly from?: Seq; readonly limit?: number } = {},
): AsyncGenerator<HistoryItem<D>> {
  let from = options.from ?? 0;
  for (;;) {
    const page = await ledger.read(stream, from, options.limit);
    if (page.kind === "archived") {
      yield { kind: "archived", lowWater: page.lowWater, anchor: page.anchor };
      from = page.lowWater;
      continue;
    }
    for (const entry of page.entries) {
      if (!isLedgerEntry(entry.type)) yield { kind: "event", event: events.decode(entry) };
    }
    if (page.atHead) return;
    from = page.next;
  }
}

/** Where a reader is in every partition it follows; JSON-friendly, so it can be saved and handed back as `from`. */
export type Checkpoint = Readonly<Record<Partition, Cursor>>;

export interface FollowOptions {
  /** Read the type under this scope: `acme` reads `acme/order/*`. */
  readonly scope?: string;
  /** One partition; by default every partition of the ledger. */
  readonly partition?: Partition;
  /** Resume here; `null` starts from the oldest retained position. */
  readonly from?: Checkpoint | null;
  readonly signal?: AbortSignal;
  /** Entries per page per partition. */
  readonly limit?: number;
}

/** A partition's feed moved under the reader: trimmed past retention, or rolled back by a lossy failover. */
export type FeedMark =
  | { readonly kind: "trimmed"; readonly partition: Partition; readonly from: Cursor }
  | { readonly kind: "stale"; readonly partition: Partition; readonly from: Cursor };

/**
 * An event of some stream of the type, or a mark where a partition's feed moved. `checkpoint`
 * is set on the last item of each page and `null` before it, so a reader that saves it after
 * every item can never skip the rest of a page.
 */
export type FeedItem<D extends EventDefs> =
  | {
      readonly kind: "event";
      readonly stream: StreamName;
      readonly event: Event<D>;
      readonly entry: Entry;
      readonly checkpoint: Checkpoint | null;
    }
  | FeedMark;

/** The feed of this type's streams, forever: pages every followed partition, waits when all are caught up, ends when `signal` aborts. */
export async function* follow<D extends EventDefs>(
  ledger: Ledger,
  type: StreamType<D>,
  options: FollowOptions = {},
): AsyncGenerator<FeedItem<D>> {
  const events = options.scope === undefined ? type : type.in(options.scope);
  const prefix = events.prefix ?? events.pattern;
  for await (const item of pages(ledger, { ...options, prefix })) {
    if (item.kind === "round") continue;
    if (item.kind !== "page") {
      yield item;
      continue;
    }
    const matched = item.entries.filter(
      (entry) => events.matches(entry.stream) && !isLedgerEntry(entry.type),
    );
    for (const [i, entry] of matched.entries()) {
      const checkpoint = i === matched.length - 1 ? item.checkpoint : null;
      yield { kind: "event", stream: entry.stream, event: events.decode(entry), entry, checkpoint };
    }
  }
}

/** A stream's state as it changes, with `checkpoint` as in `FeedItem`; after a mark, every state is rebuilt. */
export type ProjectionItem<S> =
  | {
      readonly kind: "state";
      readonly stream: StreamName;
      readonly state: S;
      readonly checkpoint: Checkpoint | null;
    }
  | FeedMark;

/**
 * A read model with no second implementation: the fold applied along the feed. On first sight
 * of a stream its state is loaded whole (the head, which is at or past the feed's position),
 * then feed events past it are folded in.
 */
export async function* project<S, D extends EventDefs>(
  ledger: Ledger,
  fold: Fold<S, D>,
  options: FollowOptions = {},
): AsyncGenerator<ProjectionItem<S>> {
  const states = new Map<StreamName, { state: S; next: Seq }>();
  for await (const item of follow(ledger, fold.events, options)) {
    if (item.kind !== "event") {
      states.clear();
      yield item;
      continue;
    }
    let known = states.get(item.stream);
    if (!known) {
      const loaded = await load(ledger, fold, item.stream);
      known = { state: loaded.state, next: loaded.next };
      states.set(item.stream, known);
    } else if (item.entry.seq >= known.next) {
      known.state = fold.apply(known.state, item.event);
      known.next = item.entry.seq + 1;
    } else if (item.checkpoint === null) {
      continue;
    }
    yield { kind: "state", stream: item.stream, state: known.state, checkpoint: item.checkpoint };
  }
}

/** Feed pages across partitions, each with the checkpoint that stands once it is handled. */
export type Paged =
  | {
      readonly kind: "page";
      readonly partition: Partition;
      readonly entries: readonly Entry[];
      readonly checkpoint: Checkpoint;
    }
  /** With `rounds`: every partition has been paged once since the last mark. */
  | { readonly kind: "round" }
  | FeedMark;

export async function* pages(
  ledger: Ledger,
  options: FollowOptions & { readonly prefix?: string; readonly rounds?: boolean },
): AsyncGenerator<Paged> {
  const { signal } = options;
  const partitions =
    options.partition === undefined
      ? Array.from({ length: ledger.partitions }, (_, p) => p)
      : [options.partition];
  const cursors = new Map<Partition, Cursor | null>(
    partitions.map((p) => [p, options.from?.[p] ?? null]),
  );
  const checkpoint = (): Checkpoint => {
    const out: Record<Partition, Cursor> = {};
    for (const [p, c] of cursors) if (c !== null) out[p] = c;
    return out;
  };
  for (;;) {
    if (signal?.aborted) return;
    let behind = false;
    for (const partition of partitions) {
      let page;
      try {
        page = await ledger.readAll(partition, cursors.get(partition) ?? null, {
          limit: options.limit,
          prefix: options.prefix,
        });
      } catch (error) {
        if (!(error instanceof LedgerCursorStale)) throw error;
        cursors.set(partition, error.resumeFrom);
        behind = true;
        yield { kind: "stale", partition, from: error.resumeFrom };
        continue;
      }
      if (page.kind === "trimmed") {
        cursors.set(partition, page.from);
        behind = true;
        yield { kind: "trimmed", partition, from: page.from };
        continue;
      }
      cursors.set(partition, page.next);
      if (page.entries.length > 0) {
        yield { kind: "page", partition, entries: page.entries, checkpoint: checkpoint() };
      }
      if (!page.caughtUp) behind = true;
    }
    if (options.rounds) yield { kind: "round" };
    if (behind) continue;
    try {
      await ledger.wait(cursors, signal);
    } catch (error) {
      if (signal?.aborted) return;
      throw error;
    }
  }
}

/** The feed as a WHATWG stream: entries with page-final checkpoints and the marks, closing on `signal` or cancel. */
export function feedReadable(
  ledger: Ledger,
  options: FollowOptions & { readonly prefix?: string } = {},
): ReadableStream<{ readonly entry: Entry; readonly checkpoint: Checkpoint | null } | FeedMark> {
  const closing = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, closing.signal])
    : closing.signal;
  const source = pages(ledger, { ...options, signal });
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await source.next();
      if (done) return controller.close();
      if (value.kind === "round") return;
      if (value.kind !== "page") return controller.enqueue(value);
      value.entries.forEach((entry, i) =>
        controller.enqueue({
          entry,
          checkpoint: i === value.entries.length - 1 ? value.checkpoint : null,
        }),
      );
    },
    cancel() {
      closing.abort();
      void source.return(undefined);
    },
  });
}
