import type { AppendResult, Hash, Ledger, Limits, Seq, StreamName, WriteId } from "../contract.js";
import { isRefusal, type CommandOf, type Decider, type Handlers } from "./decider.js";
import type { EventDefs, Proposal } from "./events.js";
import type { AnyFold, SnapshotStore } from "./fold.js";
import { load, snapshotEntry, type Loaded, type SnapshotEvent } from "./load.js";
import {
  follow,
  project,
  tail,
  type FollowOptions,
  type Followed,
  type Projected,
  type Tailed,
} from "./read.js";

/** How a binding snapshots: in the stream itself (irreversible: the prefix is archived), or in a store of the caller's. */
export type Snapshots<S> =
  | {
      readonly kind: "inStream";
      readonly every: number;
      readonly folds: readonly AnyFold[];
    }
  | { readonly kind: "cached"; readonly store: SnapshotStore<S>; readonly every: number };

export const inStream = (options: {
  readonly every: number;
  readonly folds?: readonly AnyFold[];
}): Snapshots<never> => ({ kind: "inStream", every: options.every, folds: options.folds ?? [] });

export const cached = <S>(
  store: SnapshotStore<S>,
  options: { readonly every?: number } = {},
): Snapshots<S> => ({
  kind: "cached",
  store,
  every: options.every ?? 100,
});

export type StreamEvent =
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
  | SnapshotEvent;

export interface BindOptions<S> {
  readonly snapshots?: Snapshots<S>;
  readonly budget?: { readonly attempts?: number };
  /** Provenance for every event a run appends, when the proposal carries none of its own. */
  readonly meta?: (context: {
    readonly stream: StreamName;
    readonly command: string;
    readonly payload: unknown;
  }) => Uint8Array | undefined;
  readonly observe?: (event: StreamEvent) => void;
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
      /** The state just after this command's events. */
      readonly state: S;
      readonly next: Seq;
      readonly lastHash: Hash;
      readonly replayed: boolean;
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
  | Exclude<AppendResult, { kind: "ok" | "conflict" }>;

export interface Bound<S, D extends EventDefs, H extends Handlers<S, D>> {
  readonly ledger: Ledger;
  readonly decider: Decider<S, D, H>;
  run<K extends keyof H & string>(
    stream: StreamName,
    command: K,
    payload: CommandOf<H, K>,
    options: RunOptions,
  ): Promise<RunResult<S>>;
  load(stream: StreamName): Promise<Loaded<S>>;
  tail(
    stream: StreamName,
    options?: { readonly from?: Seq; readonly limit?: number },
  ): AsyncIterable<Tailed<D>>;
  follow(options?: FollowOptions): AsyncIterable<Followed<D>>;
  project(options?: FollowOptions): AsyncIterable<Projected<S>>;
}

const DEFAULT_ATTEMPTS = 8;

/** A decider over a ledger: `run` is one durable step, serialised per stream within this process. */
export function bind<S, D extends EventDefs, H extends Handlers<S, D>>(
  ledger: Ledger,
  decider: Decider<S, D, H>,
  options: BindOptions<S> = {},
): Bound<S, D, H> {
  const { fold } = decider;
  const { events } = fold;
  const attempts = options.budget?.attempts ?? DEFAULT_ATTEMPTS;
  const observe = options.observe ?? noop;
  const snapshots = options.snapshots;
  const store = snapshots?.kind === "cached" ? snapshots.store : undefined;
  const lanes = new Map<StreamName, Promise<unknown>>();

  const inLane = <T>(stream: StreamName, operation: () => Promise<T>): Promise<T> => {
    const previous = lanes.get(stream) ?? Promise.resolve();
    const mine = previous.then(operation, operation);
    const settled = mine.then(noop, noop);
    lanes.set(stream, settled);
    void settled.then(() => {
      if (lanes.get(stream) === settled) lanes.delete(stream);
    });
    return mine;
  };

  const loadWith = (stream: StreamName, until?: Seq) =>
    load(ledger, fold, stream, { snapshots: store, until, observe });

  const run = async <K extends keyof H & string>(
    stream: StreamName,
    command: K,
    payload: CommandOf<H, K>,
    runOptions: RunOptions,
  ): Promise<RunResult<S>> => {
    assertWriteId(runOptions.writeId);
    const handler = decider.handlers[command];
    if (!handler) throw new TypeError(`${command} is not a command of this decider`);
    const earlier = await ledger.info(stream, runOptions.writeId);
    if (earlier?.landed) {
      const then = await loadWith(stream, earlier.landed.last + 1);
      observe({ kind: "ran", stream, command, attempts: 0, appended: 0, replayed: true });
      return {
        kind: "ok",
        state: then.state,
        next: earlier.landed.last + 1,
        lastHash: earlier.landed.lastHash,
        replayed: true,
      };
    }
    let loaded = await loadWith(stream);
    for (let attempt = 1; ; attempt++) {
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
        };
      }
      const meta = runOptions.meta ?? options.meta?.({ stream, command, payload });
      const proposals = decision.map(
        (p): Proposal<D> => (p.meta === undefined && meta ? { ...p, meta } : p),
      );
      const snapshotting =
        snapshots?.kind === "inStream" && loaded.sinceAnchor >= snapshots.every && loaded.next > 0;
      const entries = [
        ...(snapshotting
          ? [
              await inStreamSnapshot(
                stream,
                loaded,
                snapshots!.kind === "inStream" ? snapshots.folds : [],
              ),
            ]
          : []),
        ...proposals.map((p) => events.encode(p)),
      ];
      const result = await ledger.append(stream, {
        expect: { next: loaded.next, lastHash: loaded.lastHash },
        entries,
        writeId: runOptions.writeId,
        ...(runOptions.seal ? { seal: true } : {}),
        ...(snapshotting ? { archivePrior: true } : {}),
      });
      switch (result.kind) {
        case "ok": {
          if (result.replayed) {
            const then = await loadWith(stream, result.next);
            observe({
              kind: "ran",
              stream,
              command,
              attempts: attempt,
              appended: 0,
              replayed: true,
            });
            return {
              kind: "ok",
              state: then.state,
              next: result.next,
              lastHash: result.lastHash,
              replayed: true,
            };
          }
          let state = loaded.state;
          let seq = result.first + (snapshotting ? 1 : 0);
          for (const p of proposals) {
            state = fold.apply(state, {
              ...p,
              seq: seq++,
              meta: p.meta ?? null,
              redacted: false,
              unknown: false,
            } as never);
          }
          if (
            store &&
            snapshots?.kind === "cached" &&
            result.next - loaded.lowWater >= snapshots.every
          ) {
            await store.put({
              fold: fold.name,
              version: fold.version,
              stream,
              upTo: result.next,
              hashAt: result.lastHash,
              state,
            });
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
          };
        }
        case "conflict": {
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
          loaded = await loadWith(stream);
          continue;
        }
        default:
          return result;
      }
    }
  };

  /** Every listed fold's state at the fence, encoded as the snapshot entry. */
  const inStreamSnapshot = async (
    stream: StreamName,
    loaded: Loaded<S>,
    folds: readonly AnyFold[],
  ) => {
    const states = new Map<string, unknown>([[fold.key, loaded.state]]);
    for (const other of folds) {
      if (other.key === fold.key) continue;
      const theirs = await load(ledger, other, stream, { until: loaded.next });
      states.set(other.key, theirs.state);
    }
    return snapshotEntry(events.codec, states);
  };

  return {
    ledger,
    decider,
    run: (stream, command, payload, runOptions) =>
      inLane(stream, () => run(stream, command, payload, runOptions)),
    load: (stream) => loadWith(stream),
    tail: (stream, o) => tail(ledger, events, stream, o),
    follow: (o) => follow(ledger, events, o),
    project: (o) => project(ledger, fold, o),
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

function assertWriteId(writeId: unknown): void {
  if (typeof writeId !== "string" || writeId.length === 0)
    throw new TypeError("run needs the caller's writeId");
}

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const noop = () => {};

export type { Limits };
