import type { Hash, Seq, StreamName } from "../contract.js";
import type { Event, EventDefs, StreamType } from "./events.js";

/**
 * The meaning of a stream: a pure, synchronous fold over its events. `version` is part of
 * every snapshot key, so a changed `apply` under a new version never meets an old snapshot.
 * The state is plain data: it is never mutated, and a codec must round-trip it for a snapshot
 * to be written.
 */
export interface FoldSpec<S, D extends EventDefs> {
  readonly name: string;
  readonly version: number;
  readonly init: () => S;
  readonly apply: (state: NoInfer<S>, event: Event<D>) => NoInfer<S>;
}

export interface Fold<S, D extends EventDefs> extends FoldSpec<S, D> {
  readonly events: StreamType<D>;
  /** `name@version`: the fold's identity in a snapshot. */
  readonly key: string;
}

/** A fold of any state over any stream type: what a list of folds to snapshot holds. */
// oxlint-disable-next-line typescript/no-explicit-any
export type AnyFold = Fold<any, any>;

/**
 * `fold(events, spec)` infers the state from `init`; `fold<S>()(events, spec)` pins it, which
 * keeps literal unions in the state (TypeScript widens them when the state is inferred and
 * `apply` is checked in the same call).
 */
export function fold<S>(): <D extends EventDefs>(
  events: StreamType<D>,
  spec: FoldSpec<S, D>,
) => Fold<S, D>;
export function fold<S, D extends EventDefs>(
  events: StreamType<D>,
  spec: FoldSpec<S, D>,
): Fold<S, D>;
export function fold<S, D extends EventDefs>(
  events?: StreamType<D>,
  spec?: FoldSpec<S, D>,
): unknown {
  if (events === undefined) return (e: StreamType<D>, f: FoldSpec<S, D>) => make(e, f);
  return make(events, spec!);
}

function make<S, D extends EventDefs>(events: StreamType<D>, spec: FoldSpec<S, D>): Fold<S, D> {
  if (!Number.isSafeInteger(spec.version) || spec.version < 1) {
    throw new TypeError(`fold ${spec.name}: version is a positive integer`);
  }
  if (spec.name.includes("@")) throw new TypeError(`fold ${spec.name}: no "@" in a fold name`);
  return Object.freeze({ ...spec, events, key: `${spec.name}@${spec.version}` });
}

/**
 * A fold's state at `upTo`, with the chain hash at `upTo - 1` as the proof of where it stands.
 * The hash proves the position, not the state: a store that keeps a wrong `state` under the
 * right `hashAt` is believed.
 */
export interface Snapshot<S> {
  readonly fold: string;
  readonly version: number;
  readonly stream: StreamName;
  readonly upTo: Seq;
  readonly hashAt: Hash;
  readonly state: S;
}

export interface SnapshotKey {
  readonly fold: string;
  readonly version: number;
  readonly stream: StreamName;
}

/** Any key-value store: the latest snapshot per key. Nothing durable is promised; a lost one costs a replay. */
export interface SnapshotStore<S> {
  get(key: SnapshotKey): Promise<Snapshot<S> | null>;
  put(snapshot: Snapshot<S>): Promise<void>;
}

/** A snapshot store in a `Map`, for tests and single-process caches; states are copied in and out. */
export function snapshotMap<S>(): SnapshotStore<S> & {
  readonly size: number;
  readonly puts: number;
} {
  const map = new Map<string, Snapshot<S>>();
  let puts = 0;
  const keyOf = (key: SnapshotKey) => `${key.fold}@${key.version}\u0000${key.stream}`;
  return {
    get size() {
      return map.size;
    },
    get puts() {
      return puts;
    },
    async get(key) {
      const found = map.get(keyOf(key));
      return found ? { ...found, state: structuredClone(found.state) } : null;
    },
    async put(snapshot) {
      puts++;
      map.set(keyOf(snapshot), { ...snapshot, state: structuredClone(snapshot.state) });
    },
  };
}
