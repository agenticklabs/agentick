import {
  SNAPSHOT,
  type Entry,
  type Hash,
  type Ledger,
  type Seq,
  type StreamName,
} from "../contract.js";
import { genesis } from "../chain.js";
import { sameBytes } from "../head.js";
import type { Codec, EventDefs } from "./events.js";
import type { Fold, Snapshot, SnapshotStore } from "./fold.js";

/** The data of an in-stream snapshot entry (the kernel's `SNAPSHOT` type): every listed fold's state. */
export interface InStreamSnapshot {
  readonly v: 1;
  readonly folds: Readonly<Record<string, unknown>>;
}

/** A fold's state at the head, with the fence the state was read under. */
export interface Loaded<S> {
  readonly state: S;
  readonly next: Seq;
  readonly lastHash: Hash;
  readonly lowWater: Seq;
  readonly sealed: boolean;
  /** Entries since `lowWater`, for the snapshot cadence. */
  readonly sinceAnchor: number;
}

export interface LoadOptions<S> {
  readonly snapshots?: SnapshotStore<S>;
  /** Fold only up to this position: the state just after a replayed append. */
  readonly until?: Seq;
  readonly observe?: (event: SnapshotEvent) => void;
  readonly pageSize?: number;
}

export type SnapshotEvent =
  | {
      readonly kind: "snapshotUsed";
      readonly stream: StreamName;
      readonly fold: string;
      readonly upTo: Seq;
    }
  | {
      readonly kind: "snapshotRejected";
      readonly stream: StreamName;
      readonly fold: string;
      readonly upTo: Seq;
      readonly reason: "hash" | "archived" | "ahead";
    };

/** The stream's history before a fold's in-stream snapshot is reclaimed; the fold was not in it. */
export class SnapshotError extends Error {
  readonly name = "SnapshotError";
  constructor(
    readonly stream: StreamName,
    readonly fold: string,
    readonly at: Seq,
    message: string,
  ) {
    super(`${stream}: ${fold} ${message} (snapshot at ${at})`);
  }
}

/**
 * Read a stream into a fold: a cached snapshot if it checks against the chain, else the anchor
 * (an in-stream snapshot, or genesis), then every retained entry to the head.
 */
export async function load<S, D extends EventDefs>(
  ledger: Ledger,
  fold: Fold<S, D>,
  stream: StreamName,
  options: LoadOptions<S> = {},
): Promise<Loaded<S>> {
  const { pageSize = 1000, until } = options;
  const head = await ledger.info(stream);
  if (!head) {
    return {
      state: fold.init(),
      next: 0,
      lastHash: genesis(),
      lowWater: 0,
      sealed: false,
      sinceAnchor: 0,
    };
  }

  let state: S | undefined;
  let from = head.lowWater;
  const cached =
    options.snapshots &&
    (await options.snapshots.get({ fold: fold.name, version: fold.version, stream }));
  if (cached) {
    const verdict = await verify(ledger, stream, cached, head.lowWater, head.anchor);
    if (verdict === "ok") {
      state = cached.state;
      from = cached.upTo;
      options.observe?.({ kind: "snapshotUsed", stream, fold: fold.key, upTo: cached.upTo });
    } else {
      options.observe?.({
        kind: "snapshotRejected",
        stream,
        fold: fold.key,
        upTo: cached.upTo,
        reason: verdict,
      });
    }
  }

  let lastHash: Hash = head.lastHash;
  let next = head.next;
  for (;;) {
    const page = await ledger.read(stream, from, pageSize);
    if (page.kind === "archived") {
      // The anchor moved under us: start again from the new one.
      from = page.lowWater;
      state = undefined;
      continue;
    }
    for (const entry of page.entries) {
      if (until !== undefined && entry.seq >= until) {
        return {
          state: state ?? fold.init(),
          next: until,
          lastHash: previousHash(page.entries, entry, head.anchor),
          lowWater: head.lowWater,
          sealed: false,
          sinceAnchor: until - head.lowWater,
        };
      }
      if (state === undefined) state = seed(fold, stream, entry);
      if (entry.type === SNAPSHOT) continue;
      state = fold.apply(state, fold.events.decode(entry));
      lastHash = entry.hash;
    }
    if (page.entries.length > 0) {
      lastHash = page.entries[page.entries.length - 1]!.hash;
    }
    next = page.next;
    if (page.atHead) break;
    from = page.next;
  }
  return {
    state: state ?? fold.init(),
    next,
    lastHash,
    lowWater: head.lowWater,
    sealed: head.sealed,
    sinceAnchor: next - head.lowWater,
  };
}

/** The first retained entry is either an in-stream snapshot, which seeds the fold, or the fold starts fresh. */
function seed<S, D extends EventDefs>(fold: Fold<S, D>, stream: StreamName, first: Entry): S {
  if (first.type !== SNAPSHOT) return fold.init();
  if (first.data === null)
    throw new SnapshotError(stream, fold.key, first.seq, "snapshot was redacted");
  const decoded = fold.events.codec.decode(first.data) as InStreamSnapshot;
  if (!(fold.key in decoded.folds)) {
    throw new SnapshotError(
      stream,
      fold.key,
      first.seq,
      "was not snapshotted; its earlier history is reclaimed",
    );
  }
  return decoded.folds[fold.key] as S;
}

/** Encode the states of `folds` as the data of an in-stream snapshot entry. */
export function snapshotEntry(
  codec: Codec,
  states: ReadonlyMap<string, unknown>,
): { type: string; data: Uint8Array } {
  const folds: Record<string, unknown> = {};
  for (const [key, state] of states) folds[key] = state;
  return { type: SNAPSHOT, data: codec.encode({ v: 1, folds } satisfies InStreamSnapshot) };
}

/**
 * A snapshot stands only if the chain hash at `upTo - 1` is what it claims: at the anchor,
 * `anchor`; before genesis, `genesis()`; otherwise the entry's `hash`. Below the anchor nothing
 * can be checked; past the head it is from a world that was rolled back.
 */
async function verify<S>(
  ledger: Ledger,
  stream: StreamName,
  snapshot: Snapshot<S>,
  lowWater: Seq,
  anchor: Hash,
): Promise<"ok" | "hash" | "archived" | "ahead"> {
  if (snapshot.upTo === 0) return sameBytes(snapshot.hashAt, genesis()) ? "ok" : "hash";
  if (snapshot.upTo < lowWater) return "archived";
  if (snapshot.upTo === lowWater) return sameBytes(snapshot.hashAt, anchor) ? "ok" : "hash";
  const page = await ledger.read(stream, snapshot.upTo - 1, 1);
  if (page.kind === "archived") return "archived";
  const [entry] = page.entries;
  if (!entry) return "ahead";
  return sameBytes(entry.hash, snapshot.hashAt) ? "ok" : "hash";
}

const previousHash = (entries: readonly Entry[], before: Entry, anchor: Hash): Hash => {
  const index = entries.indexOf(before);
  return index > 0 ? entries[index - 1]!.hash : anchor;
};
