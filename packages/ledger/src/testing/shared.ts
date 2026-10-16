import { FORMATS, type Hasher } from "../chain.js";
import type { Cursor, Entry, FeedPage, Hash, Limits, Proposed } from "../contract.js";
import type { Durable, LedgerStore, Lossy } from "../store.js";

/** What a store factory is handed, so retention, clock and limits are tested on every store. */
export interface StoreOptions {
  readonly partitions: number;
  /** The store's clock. A store that cannot take one declares its own retention, and the clocked tests skip. */
  readonly now: () => number;
  /** Milliseconds. */
  readonly retention: number;
  readonly limits?: Partial<Limits>;
}

export type MakeStore = (options: StoreOptions) => LedgerStore | Promise<LedgerStore>;

export const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
export const decode = (bytes: Uint8Array | null): string =>
  new TextDecoder().decode(bytes ?? new Uint8Array());
export const event = (text: string, type = "test.event"): Proposed => ({
  type,
  data: encode(text),
});
export const writeId = (): string => crypto.randomUUID();

type Entries = Extract<FeedPage, { kind: "entries" }>;

/** The page, or a failure naming the trim. */
export function entriesPage(page: FeedPage): Entries {
  if (page.kind !== "entries") throw new Error(`the feed was trimmed; resume from ${page.from}`);
  return page;
}

/** Every entry of a partition after `cursor`, paged until the feed is caught up. */
export async function drainFeed(
  page: (cursor: Cursor | null) => Promise<FeedPage>,
  cursor: Cursor | null = null,
): Promise<{ entries: Entry[]; next: Cursor }> {
  const entries: Entry[] = [];
  for (;;) {
    const read = entriesPage(await page(cursor));
    entries.push(...read.entries);
    cursor = read.next;
    if (read.caughtUp) return { entries, next: cursor };
  }
}

/** The chain folded over `entries` from `from`, in each entry's format; throws at the first entry that does not chain. */
export function foldChain(hash: Hasher, entries: readonly Entry[], from: Hash): Hash {
  let prev = from;
  for (const entry of entries) {
    const format = FORMATS.get(entry.format)!;
    const metaHash = entry.meta ? hash(entry.meta) : null;
    prev = format.chain(hash, prev, entry.seq, format.frameDigest(hash, { ...entry, metaHash }));
    if (!prev.every((byte, i) => byte === entry.hash[i])) {
      throw new Error(`${entry.stream}#${entry.seq} does not chain to its predecessor`);
    }
  }
  return prev;
}

/** The feed may trail commits (DESIGN.md concern 3): assertions about it are retried briefly. */
export async function eventually<T>(check: () => Promise<T>, ms = 2_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() >= until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

/** Resolves to `"woken"` or `"timeout"`, whichever comes first. */
export const raced = (waiting: Promise<unknown>, ms = 1_000): Promise<"woken" | "timeout"> =>
  Promise.race([
    waiting.then(() => "woken" as const),
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms)),
  ]);

/** Two stream names in different categories that share a partition. */
export function sharedPartitionNames(
  partitionOf: (name: string) => number,
): readonly [string, string] {
  const first = "a/0";
  for (let i = 0; ; i++) {
    const second = `b/${i}`;
    if (partitionOf(second) === partitionOf(first)) return [first, second];
  }
}

/** Whether a store can lose history on purpose, as `memory()` can. */
export const lossy = (store: LedgerStore): (LedgerStore & Lossy) | undefined =>
  typeof (store as Partial<Lossy>).checkpoint === "function" &&
  typeof (store as Partial<Lossy>).failover === "function"
    ? (store as LedgerStore & Lossy)
    : undefined;

/** Whether a store's data outlives its handle, as a file-backed store's does. */
export const durable = (store: LedgerStore): (LedgerStore & Durable) | undefined =>
  typeof (store as Partial<Durable>).reopen === "function" &&
  typeof (store as Partial<Durable>).loseGeneration === "function"
    ? (store as LedgerStore & Durable)
    : undefined;
