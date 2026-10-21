import type { Entry, Ledger, StreamName } from "../contract.js";
import { isLedgerEntry, type Event, type StreamType } from "./events.js";
import { pages, type Checkpoint, type FeedMark, type FollowOptions } from "./read.js";

// oxlint-disable-next-line typescript/no-explicit-any
export type AnyStreamType = StreamType<any>;

type DefsOf<T> = T extends StreamType<infer D> ? D : never;

/** An event of one of a view's sources, with which source it came from. */
export interface SourceEvent<T extends AnyStreamType> {
  readonly source: T;
  readonly stream: StreamName;
  readonly event: Event<DefsOf<T>>;
  readonly entry: Entry;
}

export type SourceEvents<Ts extends readonly AnyStreamType[]> = {
  [I in keyof Ts]: SourceEvent<Ts[I]>;
}[number];

/**
 * A view over several stream types: a filter, an order and a map, all pure functions of one
 * event, so what a view yields is a function of the ledger. Sources are read with one feed
 * page per partition under their longest common prefix (the store's one pushdown) and told
 * apart client-side; a source whose prefix another source's covers is matched first.
 */
export interface ViewSpec<Ts extends readonly AnyStreamType[], E> {
  readonly sources: Ts;
  readonly where?: (event: SourceEvents<Ts>) => boolean;
  /**
   * Merge key. Items are sorted by it within a flush — one round of pages over every
   * partition — and by arrival across flushes: the feed has no order across partitions, and a
   * key can only order what has arrived.
   */
  readonly orderBy?: (event: SourceEvents<Ts>) => number | string;
  readonly map?: (event: SourceEvents<Ts>) => E;
}

export type ViewItem<E> =
  | {
      readonly kind: "event";
      readonly item: E;
      readonly stream: StreamName;
      readonly entry: Entry;
      readonly checkpoint: Checkpoint | null;
    }
  | FeedMark;

export interface View<Ts extends readonly AnyStreamType[], E> {
  readonly spec: ViewSpec<Ts, E>;
  /** The view under a scope: every source under `scope`. */
  in(scope: string): View<Ts, E>;
  follow(ledger: Ledger, options?: FollowOptions): AsyncIterable<ViewItem<E>>;
}

export function view<const Ts extends readonly AnyStreamType[], E = SourceEvents<Ts>>(
  spec: ViewSpec<Ts, E>,
): View<Ts, E> {
  if (spec.sources.length === 0) throw new TypeError("a view has at least one source");
  const map = spec.map ?? ((e: SourceEvents<Ts>) => e as unknown as E);
  return {
    spec,
    in: (scope) =>
      view({ ...spec, sources: spec.sources.map((s) => s.in(scope)) as unknown as Ts }),
    follow: (ledger, options) => followView(ledger, spec, map, options),
  };
}

async function* followView<Ts extends readonly AnyStreamType[], E>(
  ledger: Ledger,
  spec: ViewSpec<Ts, E>,
  map: (event: SourceEvents<Ts>) => E,
  options: FollowOptions = {},
): AsyncGenerator<ViewItem<E>> {
  const sources = (
    options.scope === undefined ? spec.sources : spec.sources.map((s) => s.in(options.scope!))
  ) as Ts;
  const prefix = commonPrefix(sources.map((s) => s.prefix ?? s.pattern));
  const decode = (entry: Entry): SourceEvents<Ts> | undefined => {
    if (isLedgerEntry(entry.type)) return undefined;
    const source = sources.find((s) => s.matches(entry.stream));
    if (!source) return undefined;
    const event = {
      source,
      stream: entry.stream,
      event: source.decode(entry),
      entry,
    } as SourceEvents<Ts>;
    return spec.where === undefined || spec.where(event) ? event : undefined;
  };
  const emit = (event: SourceEvents<Ts>, checkpoint: Checkpoint | null): ViewItem<E> => ({
    kind: "event",
    item: map(event),
    stream: event.stream,
    entry: event.entry,
    checkpoint,
  });

  if (spec.orderBy === undefined) {
    for await (const page of pages(ledger, { ...options, prefix })) {
      if (page.kind === "round") continue;
      if (page.kind !== "page") {
        yield page;
        continue;
      }
      const matched = page.entries.map(decode).filter((e) => e !== undefined);
      for (const [i, event] of matched.entries()) {
        yield emit(event, i === matched.length - 1 ? page.checkpoint : null);
      }
    }
    return;
  }

  // Ordered: gather a flush — one round of pages over every partition — then sort it.
  const { orderBy } = spec;
  let flush: SourceEvents<Ts>[] = [];
  let checkpoint: Checkpoint | null = null;
  for await (const page of pages(ledger, { ...options, prefix, rounds: true })) {
    if (page.kind === "round") {
      if (flush.length > 0) {
        const sorted = flush
          .map((e, i) => ({ e, i, k: orderBy(e) }))
          .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : a.i - b.i));
        for (const [i, { e }] of sorted.entries())
          yield emit(e, i === sorted.length - 1 ? checkpoint : null);
        flush = [];
      }
      continue;
    }
    if (page.kind !== "page") {
      yield page;
      continue;
    }
    flush.push(...page.entries.map(decode).filter((e) => e !== undefined));
    checkpoint = page.checkpoint;
  }
}

/** The longest common prefix of the sources' prefixes, cut at a path boundary. */
export function commonPrefix(prefixes: readonly string[]): string {
  let common = prefixes[0] ?? "";
  for (const p of prefixes.slice(1)) {
    let i = 0;
    while (i < common.length && i < p.length && common[i] === p[i]) i++;
    common = common.slice(0, i);
  }
  const cut = common.lastIndexOf("/");
  return cut === -1 ? "" : common.slice(0, cut + 1);
}
