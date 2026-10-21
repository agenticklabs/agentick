import { LedgerUnavailable, type StreamName } from "../contract.js";
import type { LedgerStore, Loaded } from "../store.js";
import type { Scheduler } from "./scheduler.js";

/**
 * The faults a client's commits and loads meet, as a ladder over one draw in `[0, 1)` scaled by
 * the fault rate: each row is the fraction of the rate it takes. `FAULT_PATHS` is the list the
 * simulation must reach, derived from here so the two cannot disagree.
 */
export const FAULTS = [
  ["commit:not-sent", 1],
  ["commit:reply-lost", 1],
  ["commit:duplicated", 0.5],
  ["commit:late", 0.5],
  ["commit:unknown", 0.5],
] as const;

export type FaultPath =
  | (typeof FAULTS)[number][0]
  | "load:failed"
  | "outage"
  | "commit:late-landed";

export const FAULT_PATHS: readonly FaultPath[] = [
  ...FAULTS.map(([name]) => name),
  "commit:late-landed",
  "load:failed",
  "outage",
];

/** One commit that returned `true`: identified by its writeId and the clock the store stamped. */
export interface Landing {
  readonly call: number;
  readonly stream: StreamName;
  readonly writeId: string;
  readonly first: number;
  readonly size: number;
  /** The scheduler clock when it landed, which is the `storedAt` the store stamped. */
  readonly clock: number;
}

/** What really happened in a run, which the fault layer records and the oracle judges by. */
export interface Truth {
  readonly scheduler: Scheduler;
  readonly store: LedgerStore;
  readonly landings: Landing[];
  /** Landings the store must hold now. */
  live: Set<Landing>;
  /** Landings a replica would hold: what `failover()` restores. */
  durable: Set<Landing>;
  /** Landings per stream, for the fresh-fence rule. */
  readonly landedOn: Map<StreamName, number>;
  failovers: number;
  /** The scheduler clock at each failover: an entry's epoch segment is how many precede its `storedAt`. */
  readonly failoverClocks: number[];
  outageUntil: number;
  readonly violations: string[];
  count(path: string): void;
}

/** One simulated process: which call it is in, and what its last load saw. */
export interface Client {
  call: number;
  /** Per stream, what the client's last load observed: landings so far and failovers so far. */
  readonly observed: Map<StreamName, { landings: number; failovers: number }>;
  /** The last head this client was shown per stream, for the stale-replica fault. */
  readonly shown: Map<StreamName, Loaded>;
}

/**
 * A client's view of the store. Every call is a scheduler step. Commits are refused unsent,
 * land with their reply lost, land twice with the second `false` returned, land late after
 * the engine has moved on, or fail without landing; loads fail; outages span calls. With
 * `staleLoads`, a wrong-store fault: the previous answer is served again, and the oracle
 * must fail.
 */
export function faulty(
  truth: Truth,
  random: () => number,
  { rate, staleLoads = 0 }: { readonly rate: number; readonly staleLoads?: number },
  client: Client,
): LedgerStore {
  const { scheduler, store } = truth;

  const outage = (): boolean => {
    if (scheduler.clock >= truth.outageUntil && random() < rate / 8) {
      truth.outageUntil = scheduler.clock + 200 + Math.floor(random() * 3_500);
      truth.count("outage");
    }
    return scheduler.clock < truth.outageUntil;
  };

  const land = async (
    stream: StreamName,
    ifHead: Parameters<LedgerStore["commit"]>[1],
    write: Parameters<LedgerStore["commit"]>[2],
    call: number,
  ): Promise<boolean> => {
    const clock = scheduler.clock;
    const { epoch } = await store.load(stream);
    const applied = await store.commit(stream, ifHead, write);
    if (applied) {
      if (ifHead.epoch !== epoch) {
        truth.violations.push(
          `${stream}: a commit planned in epoch ${ifHead.epoch} landed in epoch ${epoch} (call ${call})`,
        );
      }
      const landing: Landing = {
        call,
        stream,
        writeId: write.receipt.writeId,
        first: write.receipt.first,
        size: write.entries.length,
        clock,
      };
      truth.landings.push(landing);
      truth.live.add(landing);
      truth.landedOn.set(stream, (truth.landedOn.get(stream) ?? 0) + 1);
    }
    return applied;
  };

  const ladder = (roll: number): FaultPath | undefined => {
    let edge = 0;
    for (const [name, share] of FAULTS) {
      edge += share * rate;
      if (roll < edge) return name;
    }
    return undefined;
  };

  return {
    backend: `faulty ${store.backend}`,
    partitions: store.partitions,
    guarantees: store.guarantees,
    limits: store.limits,
    load: (stream, writeId) =>
      scheduler.defer(`load ${stream}`, async () => {
        if (outage()) throw new Error("load: outage");
        if (random() < rate / 2) {
          truth.count("load:failed");
          throw new Error("load: connection reset");
        }
        const stale = client.shown.get(stream);
        const loaded =
          stale && random() < staleLoads
            ? { ...stale, receipt: null }
            : await store.load(stream, writeId);
        client.shown.set(stream, loaded);
        client.observed.set(stream, {
          landings: truth.landedOn.get(stream) ?? 0,
          failovers: truth.failovers,
        });
        return loaded;
      }),
    commit: (stream, ifHead, write) =>
      scheduler.defer(`commit ${stream}@${ifHead.next}`, async () => {
        const call = client.call;
        if (outage()) throw new LedgerUnavailable("commit: outage");
        const fault = ladder(random());
        if (fault) truth.count(fault);
        switch (fault) {
          case "commit:not-sent":
            throw new LedgerUnavailable("commit: not sent");
          case "commit:reply-lost":
            await land(stream, ifHead, write, call);
            throw new Error("commit: reply lost");
          case "commit:duplicated":
            await land(stream, ifHead, write, call);
            return land(stream, ifHead, write, call);
          case "commit:late":
            void scheduler.defer(`late commit ${stream}@${ifHead.next}`, async () => {
              if (await land(stream, ifHead, write, call)) truth.count("commit:late-landed");
            });
            throw new Error("commit: timed out");
          case "commit:unknown":
            throw new Error("commit: failed before sending, reported as unknown");
          default:
            return land(stream, ifHead, write, call);
        }
      }),
    readStream: (stream, from, limit) =>
      scheduler.defer(`readStream ${stream}`, () => store.readStream(stream, from, limit)),
    readPartition: (partition, cursor, read) =>
      scheduler.defer(`readPartition ${partition}`, () =>
        store.readPartition(partition, cursor, read),
      ),
    readStreams: (partition, after, limit) =>
      scheduler.defer(`readStreams ${partition}`, () => store.readStreams(partition, after, limit)),
    behind: (cursors) => scheduler.defer("behind", () => store.behind(cursors)),
    end: (partition) => scheduler.defer(`end ${partition}`, () => store.end(partition)),
    wait: store.wait ? (cursors, signal) => store.wait!(cursors, signal) : undefined,
    health: () => scheduler.defer("health", () => store.health()),
    async [Symbol.asyncDispose]() {},
  };
}
