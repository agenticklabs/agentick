import {
  isLedgerError,
  type AppendResult,
  type Entry,
  type Hash,
  type Landed,
  type Ledger,
  type Proposed,
  type Seq,
  type StreamName,
  type WriteId,
} from "../contract.js";
import { isRefusal, type CommandOf, type Decider, type Handlers } from "./decider.js";
import type { Event, EventDefs, Proposal } from "./events.js";
import type { AnyFold, SnapshotStore } from "./fold.js";
import { load, snapshotEntry, type Folded, type LoadEvent } from "./load.js";
import {
  follow,
  history,
  project,
  type FeedItem,
  type FollowOptions,
  type HistoryItem,
  type ProjectionItem,
} from "./read.js";

/** How a binding snapshots: in the stream itself (irreversible: the prefix is archived), or in a store of the caller's. */
export type Snapshots<S> =
  | { readonly kind: "inStream"; readonly every: number; readonly folds: readonly AnyFold[] }
  | { readonly kind: "cached"; readonly store: SnapshotStore<S>; readonly every: number };

/** Archive the prefix behind a `$snapshot` entry every `every` events; the history before it is reclaimed after retention. */
export const inStream = (options: {
  readonly every: number;
  readonly folds?: readonly AnyFold[];
}): Snapshots<never> => ({ kind: "inStream", every: options.every, folds: options.folds ?? [] });

/** Keep the fold's state in a store of yours every `every` events, checked against the chain before it is trusted. */
export const cached = <S>(
  store: SnapshotStore<S>,
  options: { readonly every?: number } = {},
): Snapshots<S> => ({ kind: "cached", store, every: options.every ?? 100 });

/** What a binding says about its work; emission, never interpretation. */
export type BindingEvent =
  | {
      readonly kind: "ran";
      readonly stream: StreamName;
      readonly command: string;
      readonly attempts: number;
      readonly appended: number;
      readonly replayed: boolean;
    }
  | {
      readonly kind: "refused";
      readonly stream: StreamName;
      readonly command: string;
      readonly reason: string;
    }
  | {
      readonly kind: "contended";
      readonly stream: StreamName;
      readonly command: string;
      readonly attempts: number;
    }
  | {
      readonly kind: "snapshotFailed";
      readonly stream: StreamName;
      readonly fold: string;
      readonly error: unknown;
    }
  | LoadEvent;

export interface BindOptions<S> {
  /** Readers follow the type under this scope; `use` also names its streams under it. */
  readonly scope?: string;
  readonly snapshots?: Snapshots<S>;
  readonly budget?: { readonly attempts?: number };
  /** Provenance for every event a run appends, when the proposal carries none of its own. */
  readonly meta?: (context: {
    readonly stream: StreamName;
    readonly command: string;
    readonly payload: unknown;
  }) => Uint8Array | undefined;
  /** Synchronous; an exception here is swallowed, never a correctness path. */
  readonly observe?: (event: BindingEvent) => void;
}

export interface RunOptions {
  /** The caller's idempotency key: what makes a retry "the same command". Never derived. */
  readonly writeId: WriteId;
  readonly meta?: Uint8Array;
  /** End the stream after this command's events. */
  readonly seal?: boolean;
}

export type RunResult<S> =
  | {
      readonly kind: "ok";
      /** The state after this command's events: the head for a fresh append and for a replay. */
      readonly state: S;
      readonly next: Seq;
      readonly lastHash: Hash;
      /** An earlier call with this writeId landed it; `landed` says where. */
      readonly replayed: boolean;
      readonly landed: Landed | null;
      /** The stream passed a soft limit; absent on a replay. */
      readonly nearLimit?: boolean;
    }
  | {
      readonly kind: "refused";
      readonly reason: string;
      readonly detail?: unknown;
      readonly state: S;
      readonly next: Seq;
    }
  | {
      readonly kind: "contended";
      readonly attempts: number;
      readonly state: S;
      readonly next: Seq;
      readonly lastHash: Hash;
    }
  | Exclude<AppendResult, { kind: "ok" | "conflict" | "archived" }>;

export interface Bound<S, D extends EventDefs, H extends Handlers<S, D>> {
  readonly ledger: Ledger;
  readonly decider: Decider<S, D, H>;
  run<K extends keyof H & string>(
    stream: StreamName,
    command: K,
    payload: CommandOf<H, K>,
    options: RunOptions,
  ): Promise<RunResult<S>>;
  load(stream: StreamName): Promise<Folded<S>>;
  history(
    stream: StreamName,
    options?: { readonly from?: Seq; readonly limit?: number },
  ): AsyncIterable<HistoryItem<D>>;
  follow(options?: FollowOptions): AsyncIterable<FeedItem<D>>;
  project(options?: FollowOptions): AsyncIterable<ProjectionItem<S>>;
}

const DEFAULT_ATTEMPTS = 8;

/** One lane per stream per ledger: runs from every binding of a ledger queue behind each other within the process. */
const LANES = new WeakMap<Ledger, Map<StreamName, Promise<unknown>>>();

/** A decider over a ledger: `run` is one durable step. */
export function bind<S, D extends EventDefs, H extends Handlers<S, D>>(
  ledger: Ledger,
  decider: Decider<S, D, H>,
  options: BindOptions<S> = {},
): Bound<S, D, H> {
  const { fold } = decider;
  const { events } = fold;
  const attempts = options.budget?.attempts ?? DEFAULT_ATTEMPTS;
  const observe = (event: BindingEvent): void => {
    try {
      options.observe?.(event);
    } catch {
      // The sink is broken; the step is not.
    }
  };
  const snapshots = options.snapshots;
  const store = snapshots?.kind === "cached" ? snapshots.store : undefined;

  const loadWith = (stream: StreamName, writeId?: WriteId) =>
    load(ledger, fold, stream, { snapshots: store, writeId, observe });

  const replayed = (loaded: Folded<S>): RunResult<S> => ({
    kind: "ok",
    state: loaded.state,
    next: loaded.next,
    lastHash: loaded.lastHash,
    replayed: true,
    landed: loaded.landed,
  });

  const run = async <K extends keyof H & string>(
    stream: StreamName,
    command: K,
    payload: CommandOf<H, K>,
    runOptions: RunOptions,
  ): Promise<RunResult<S>> => {
    assertWriteId(runOptions.writeId);
    const handler = decider.handlers[command];
    if (!handler) throw new TypeError(`${command} is not a command of this decider`);
    for (let attempt = 1; ; attempt++) {
      const loaded = await loadWith(stream, runOptions.writeId);
      if (loaded.landed) {
        observe({ kind: "ran", stream, command, attempts: attempt, appended: 0, replayed: true });
        return replayed(loaded);
      }
      const decision = handler(loaded.state, payload);
      if (isRefusal(decision)) {
        observe({ kind: "refused", stream, command, reason: decision.reason });
        return {
          kind: "refused",
          reason: decision.reason,
          ...(decision.detail === undefined ? {} : { detail: decision.detail }),
          state: loaded.state,
          next: loaded.next,
        };
      }
      if (decision.length === 0 && !runOptions.seal) {
        observe({ kind: "ran", stream, command, attempts: attempt, appended: 0, replayed: false });
        return {
          kind: "ok",
          state: loaded.state,
          next: loaded.next,
          lastHash: loaded.lastHash,
          replayed: false,
          landed: null,
        };
      }
      const meta = runOptions.meta ?? options.meta?.({ stream, command, payload });
      const proposals = decision.map(
        (p): Proposal<D> => (p.meta === undefined && meta ? { ...p, meta } : p),
      );
      const snapshotting =
        snapshots?.kind === "inStream" && loaded.next > 0 && loaded.sinceAnchor >= snapshots.every;
      const snapshot = snapshotting
        ? await inStreamSnapshot(stream, loaded, snapshots.folds)
        : undefined;
      const encoded = proposals.map((p) => events.encode(p));
      const first = loaded.next + (snapshot ? 1 : 0);
      // What a reader will see: the same bytes through the same decoder, before anything is written.
      const decoded = encoded.map((e, i) => events.decode(asEntry(stream, first + i, e)));

      let result: AppendResult;
      try {
        result = await ledger.append(stream, {
          expect: { next: loaded.next, lastHash: loaded.lastHash },
          entries: snapshot ? [snapshot, ...encoded] : encoded,
          writeId: runOptions.writeId,
          ...(runOptions.seal ? { seal: true } : {}),
          ...(snapshot ? { archivePrior: true } : {}),
        });
      } catch (error) {
        // The kernel compares the fence too; ours moves between attempts. A landing under this
        // writeId with this command's events is this command's landing.
        if (!(isLedgerError(error) && error.code === "write-id-reused")) throw error;
        const again = await loadWith(stream, runOptions.writeId);
        if (again.landed && (await sameEvents(stream, again.landed, encoded))) {
          observe({ kind: "ran", stream, command, attempts: attempt, appended: 0, replayed: true });
          return replayed(again);
        }
        throw error;
      }
      switch (result.kind) {
        case "ok": {
          if (result.replayed) {
            observe({
              kind: "ran",
              stream,
              command,
              attempts: attempt,
              appended: 0,
              replayed: true,
            });
            return replayed(await loadWith(stream, runOptions.writeId));
          }
          let state = loaded.state;
          for (const event of decoded) state = fold.apply(state, event);
          if (
            store &&
            snapshots?.kind === "cached" &&
            crossed(loaded.next, result.next, snapshots.every)
          ) {
            await put(store, stream, result.next, result.lastHash, state);
          }
          observe({
            kind: "ran",
            stream,
            command,
            attempts: attempt,
            appended: proposals.length,
            replayed: false,
          });
          return {
            kind: "ok",
            state,
            next: result.next,
            lastHash: result.lastHash,
            replayed: false,
            landed: null,
            nearLimit: result.nearLimit,
          };
        }
        case "conflict":
        case "archived": {
          if (attempt >= attempts) {
            observe({ kind: "contended", stream, command, attempts: attempt });
            return {
              kind: "contended",
              attempts: attempt,
              state: loaded.state,
              next: loaded.next,
              lastHash: loaded.lastHash,
            };
          }
          continue;
        }
        default:
          return result;
      }
    }
  };

  const put = async (
    into: SnapshotStore<S>,
    stream: StreamName,
    upTo: Seq,
    hashAt: Hash,
    state: S,
  ): Promise<void> => {
    try {
      await into.put({ fold: fold.name, version: fold.version, stream, upTo, hashAt, state });
    } catch (error) {
      observe({ kind: "snapshotFailed", stream, fold: fold.key, error });
    }
  };

  /** Every listed fold's state at the fence, encoded as the snapshot entry. */
  const inStreamSnapshot = async (
    stream: StreamName,
    loaded: Folded<S>,
    folds: readonly AnyFold[],
  ): Promise<Proposed> => {
    const states = new Map<string, unknown>([[fold.key, loaded.state]]);
    for (const other of folds) {
      if (other.key === fold.key) continue;
      const theirs = await load(ledger, other, stream, { until: loaded.next });
      states.set(other.key, theirs.state);
    }
    return snapshotEntry(events.codec, stream, loaded.next, states);
  };

  /** The landed entries are these events: the same types, data and meta. */
  const sameEvents = async (
    stream: StreamName,
    landed: Landed,
    encoded: readonly Proposed[],
  ): Promise<boolean> => {
    const page = await ledger.read(stream, landed.first, landed.last - landed.first + 1);
    if (page.kind !== "entries") return false;
    const theirs = page.entries.filter((e) => e.seq >= landed.first && e.seq <= landed.last);
    return (
      theirs.length === encoded.length &&
      theirs.every(
        (e, i) =>
          e.type === encoded[i]!.type &&
          e.data !== null &&
          sameBytes(e.data, encoded[i]!.data) &&
          sameBytes(e.meta ?? EMPTY, encoded[i]!.meta ?? EMPTY),
      )
    );
  };

  const inLane = <T>(stream: StreamName, operation: () => Promise<T>): Promise<T> => {
    let lanes = LANES.get(ledger);
    if (!lanes) LANES.set(ledger, (lanes = new Map()));
    const previous = lanes.get(stream) ?? Promise.resolve();
    const mine = previous.then(operation, operation);
    const settled = mine.then(noop, noop);
    lanes.set(stream, settled);
    void settled.then(() => {
      if (lanes!.get(stream) === settled) lanes!.delete(stream);
    });
    return mine;
  };

  return {
    ledger,
    decider,
    run: (stream, command, payload, runOptions) =>
      inLane(stream, () => run(stream, command, payload, runOptions)),
    load: (stream) => loadWith(stream),
    history: (stream, o) => history(ledger, events, stream, o),
    follow: (o) => follow(ledger, events, { scope: options.scope, ...o }),
    project: (o) => project(ledger, fold, { scope: options.scope, ...o }),
  };
}

/** What a decider read of another stream, as `meta` for the events it decides: the trail says it. */
export function witness(
  read: ReadonlyArray<{ readonly stream: StreamName; readonly next: Seq; readonly lastHash: Hash }>,
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      witnessed: read.map((r) => ({ stream: r.stream, next: r.next, lastHash: hex(r.lastHash) })),
    }),
  );
}

/** The `Event` a reader decodes from this proposal, before it exists: the writer folds what readers will. */
const asEntry = (stream: StreamName, seq: Seq, proposed: Proposed): Entry => ({
  stream,
  seq,
  type: proposed.type,
  data: proposed.data,
  meta: proposed.meta ?? null,
  dataHash: EMPTY,
  hash: EMPTY,
  format: 0,
  writeId: "",
  snapshot: false,
  storedAt: 0,
});

const crossed = (before: Seq, after: Seq, every: number): boolean =>
  Math.floor(after / every) > Math.floor(before / every);

function assertWriteId(writeId: unknown): void {
  if (typeof writeId !== "string" || writeId.length === 0) {
    throw new TypeError("run needs the caller's writeId");
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

const EMPTY = new Uint8Array();
const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const noop = () => {};

export type { Event };
