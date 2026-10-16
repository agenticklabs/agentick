import { isDeepStrictEqual } from "node:util";

import {
  SEAL,
  SNAPSHOT,
  type Entry,
  type Hash,
  type Landed,
  type Ledger,
  type Seq,
  type StreamName,
  type WriteId,
} from "../contract.js";
import { genesis } from "../chain.js";
import { sameBytes } from "../head.js";
import { isLedgerEntry, type Codec, type EventDefs } from "./events.js";
import type { Fold, Snapshot, SnapshotStore } from "./fold.js";

/** The data of an in-stream snapshot entry (the kernel's `SNAPSHOT` type): every listed fold's state. */
export interface InStreamSnapshot {
  readonly v: 1;
  readonly folds: Readonly<Record<string, unknown>>;
}

/** A fold's state at the head (or at `until`), with the fence the state was read under. */
export interface Folded<S> {
  readonly state: S;
  readonly next: Seq;
  readonly lastHash: Hash;
  readonly lowWater: Seq;
  readonly sealed: boolean;
  /** Events since the anchor, for the snapshot cadence. */
  readonly sinceAnchor: number;
  /** Where the asked-for `writeId` landed, when one was asked for and it did. */
  readonly landed: Landed | null;
}

export interface LoadOptions<S> {
  readonly snapshots?: SnapshotStore<S>;
  /** Fold only up to this position. */
  readonly until?: Seq;
  /** Ask the head whether this writeId landed. */
  readonly writeId?: WriteId;
  readonly observe?: (event: LoadEvent) => void;
  readonly pageSize?: number;
}

export type LoadEvent =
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
      readonly reason: "hash" | "archived" | "ahead" | "past-until";
    };

/** A state this fold cannot produce from what the stream retains. */
export class SnapshotError extends Error {
  readonly name = "SnapshotError";
  constructor(
    readonly stream: StreamName,
    readonly fold: string,
    readonly at: Seq,
    message: string,
  ) {
    super(`${stream}: ${fold} ${message} (at ${at})`);
  }
}

/**
 * Read a stream into a fold: a cached snapshot if it checks against the chain, else the anchor
 * (an in-stream snapshot, or genesis), then every retained entry to the head or to `until`.
 * The ledger's own entries are skipped; a seal is noted.
 */
export async function load<S, D extends EventDefs>(
  ledger: Ledger,
  fold: Fold<S, D>,
  stream: StreamName,
  options: LoadOptions<S> = {},
): Promise<Folded<S>> {
  const { pageSize = 1000, writeId } = options;
  const info = () => (writeId === undefined ? ledger.info(stream) : ledger.info(stream, writeId));
  let head = await info();
  if (!head) {
    return {
      state: fold.init(),
      next: 0,
      lastHash: genesis(),
      lowWater: 0,
      sealed: false,
      sinceAnchor: 0,
      landed: null,
    };
  }
  const landed = (writeId !== undefined && (head as { landed?: Landed | null }).landed) || null;
  const until = Math.min(options.until ?? Number.POSITIVE_INFINITY, head.next);
  if (until < head.lowWater) {
    throw new SnapshotError(
      stream,
      fold.key,
      until,
      "cannot fold to a position below the archived prefix",
    );
  }

  let state: S | undefined;
  let seeded = false;
  let from = head.lowWater;
  let lastHash: Hash = head.lowWater === 0 ? genesis() : head.anchor;

  const cached =
    options.snapshots &&
    (await options.snapshots.get({ fold: fold.name, version: fold.version, stream }));
  if (cached) {
    const verdict =
      options.until !== undefined && cached.upTo > until
        ? "past-until"
        : await verify(ledger, stream, cached, head.lowWater, head.anchor);
    if (verdict === "ok") {
      state = cached.state;
      from = cached.upTo;
      lastHash = cached.hashAt;
      seeded = head.lowWater > 0;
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

  let next = from;
  let sealedAt: Seq | undefined;
  reading: for (;;) {
    const page = await ledger.read(stream, from, pageSize);
    if (page.kind === "archived") {
      // The anchor moved under us: start again from the new one, with a fresh head.
      head = (await info())!;
      state = undefined;
      seeded = false;
      from = page.lowWater;
      next = from;
      lastHash = page.anchor;
      continue;
    }
    for (const entry of page.entries) {
      if (state === undefined) {
        // The anchor entry carries the state at the anchor, so it seeds even a fold that stops there.
        state = seed(fold, stream, entry);
        seeded = entry.type === SNAPSHOT;
      }
      if (entry.seq >= until) break reading;
      if (!isLedgerEntry(entry.type)) state = fold.apply(state, fold.events.decode(entry));
      else if (entry.type === SEAL) sealedAt = entry.seq;
      lastHash = entry.hash;
      next = entry.seq + 1;
    }
    if (page.atHead || page.next >= until) {
      if (page.entries.length === 0) next = Math.min(page.next, until);
      break;
    }
    from = page.next;
  }
  return {
    state: state ?? fold.init(),
    next,
    lastHash,
    lowWater: head.lowWater,
    sealed: sealedAt !== undefined ? sealedAt < next : until >= head.next && head.sealed,
    sinceAnchor: next - head.lowWater - (seeded ? 1 : 0),
    landed,
  };
}

/** The first retained entry is either an in-stream snapshot, which seeds the fold, or the fold starts fresh. */
function seed<S, D extends EventDefs>(fold: Fold<S, D>, stream: StreamName, first: Entry): S {
  if (first.type !== SNAPSHOT) return fold.init();
  let decoded: InStreamSnapshot;
  try {
    decoded = fold.events.codec.decode(first.data!) as InStreamSnapshot;
    if (decoded.v !== 1 || typeof decoded.folds !== "object" || decoded.folds === null) {
      throw new Error("shape");
    }
  } catch {
    throw new SnapshotError(
      stream,
      fold.key,
      first.seq,
      "found an in-stream snapshot it cannot read",
    );
  }
  if (!Object.hasOwn(decoded.folds, fold.key)) {
    throw new SnapshotError(
      stream,
      fold.key,
      first.seq,
      "was not in the in-stream snapshot; its earlier history is reclaimed",
    );
  }
  return decoded.folds[fold.key] as S;
}

/**
 * Encode the states of `folds` as the data of an in-stream snapshot entry. Every state must
 * come back from the codec as it went in: this entry archives the history that could rebuild it.
 */
export function snapshotEntry(
  codec: Codec,
  stream: StreamName,
  at: Seq,
  states: ReadonlyMap<string, unknown>,
): { type: string; data: Uint8Array } {
  const folds: Record<string, unknown> = {};
  for (const key of [...states.keys()].sort()) {
    const state = states.get(key);
    if (!isDeepStrictEqual(codec.decode(codec.encode(state)), state)) {
      throw new SnapshotError(
        stream,
        key,
        at,
        "has a state the codec does not round-trip; it cannot be snapshotted in the stream",
      );
    }
    folds[key] = state;
  }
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
