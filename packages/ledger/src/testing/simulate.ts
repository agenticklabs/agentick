import { describe, expect, it } from "vitest";

import {
  isLedgerError,
  LedgerCursorStale,
  REDACT,
  type AppendRequest,
  type Cursor,
  type Ledger,
  type Partition,
  type Proposed,
} from "../contract.js";
import { createLedger } from "../engine.js";
import { partitionOf } from "../partition.js";
import { FAULT_PATHS, faulty, type Client, type Truth } from "./faults.js";
import { checkInvariants, type Outcome } from "./oracle.js";
import { mulberry32, Scheduler, scheduledEnv } from "./scheduler.js";
import { lossy, type MakeStore } from "./shared.js";

export interface SimulationOptions {
  /** Ledgers sharing the store, as separate processes would. Default 4. */
  readonly clients?: number;
  readonly streams?: number;
  /** Appends each client attempts. Default 12. */
  readonly appends?: number;
  /** Probability of each injected fault per call. Default 0.1. */
  readonly faults?: number;
  /** Checkpoint and fail over lossily, if the store can. Default true. */
  readonly failover?: boolean;
  /** The store's retention, in scheduler clock units. Default forever. */
  readonly retention?: number;
  /** A wrong-store fault: serve stale loads with this probability. The run must then fail. */
  readonly staleLoads?: number;
  /** Assert every checked path was reached across the seeds. Default true; off for small variant runs. */
  readonly reach?: boolean;
}

/** What one run did: the steps and the outcomes, which a seed reproduces exactly, and what was reached. */
export interface SimulationTrace {
  readonly steps: readonly string[];
  readonly outcomes: readonly string[];
  readonly counters: ReadonlyMap<string, number>;
}

/** Every path the oracle checks must be reached across the seeds, or the suite is quiet, not green. */
const REQUIRED = [
  ...FAULT_PATHS,
  "thrown:unavailable",
  "thrown:ambiguous",
  "caller:retried",
  "result:conflict",
  "result:sealed",
  "result:archived",
  "result:replayed",
  "redacted",
  "reader:page",
];
const REQUIRED_WITH_FAILOVER = [...REQUIRED, "failover", "reader:stale"];

/**
 * Seeded faults over a store, with the contract's invariants checked on what is left. The
 * engine runs with a scheduler as its environment (DESIGN.md concern 5): every store call,
 * sleep and random draw goes through it, so a seed reproduces a run step for step. A reader
 * follows the feed throughout, holding cursors across failovers and rebuilding past a trim.
 */
export function runLedgerSimulation(
  label: string,
  makeStore: MakeStore,
  seeds: readonly number[],
  options: SimulationOptions = {},
): void {
  describe(`${label}: simulation${options.faults ? ` at ${options.faults}` : ""}`, () => {
    const reached = new Map<string, number>();
    let failoverCapable = false;

    it.each(seeds)("holds the contract under faults, seed %i", async (seed) => {
      const trace = await simulate(makeStore, seed, options);
      for (const [path, n] of trace.counters) reached.set(path, (reached.get(path) ?? 0) + n);
      failoverCapable ||= trace.counters.has("failover:capable");
    });

    it("replays a seed exactly", async () => {
      const [seed] = seeds;
      const first = await simulate(makeStore, seed!, options);
      const second = await simulate(makeStore, seed!, options);
      expect(second.steps).toEqual(first.steps);
      expect(second.outcomes).toEqual(first.outcomes);
    });

    it.skipIf(options.reach === false)("reaches every path it checks", () => {
      const required =
        failoverCapable && options.failover !== false ? REQUIRED_WITH_FAILOVER : REQUIRED;
      for (const path of required) expect(reached.get(path) ?? 0, path).toBeGreaterThan(0);
    });

    it.skipIf(!Number.isFinite(options.retention ?? Number.POSITIVE_INFINITY))(
      "trims the feed under a reader, which rebuilds",
      () => {
        expect(reached.get("reader:trimmed") ?? 0).toBeGreaterThan(0);
      },
    );
  });
}

export async function simulate(
  makeStore: MakeStore,
  seed: number,
  options: SimulationOptions = {},
): Promise<SimulationTrace> {
  const {
    clients = 4,
    streams = 3,
    appends = 12,
    faults = 0.1,
    failover = true,
    retention = Number.POSITIVE_INFINITY,
    staleLoads = 0,
  } = options;
  const scheduler = new Scheduler(mulberry32(seed));
  const counters = new Map<string, number>();
  const store = await makeStore({ partitions: 2, now: () => scheduler.clock, retention });
  const truth: Truth = {
    scheduler,
    store,
    landings: [],
    live: new Set(),
    durable: new Set(),
    landedOn: new Map(),
    failovers: 0,
    failoverClocks: [],
    outageUntil: 0,
    violations: [],
    count: (path) => counters.set(path, (counters.get(path) ?? 0) + 1),
  };
  const replica = failover ? lossy(store) : undefined;
  if (replica) truth.count("failover:capable");

  const names = Array.from({ length: streams }, (_, i) => `sim/${i}`);
  const sizes = new Map<string, number>();
  const outcomes: Outcome[] = [];
  let calls = 0;
  const nextCall = () => ++calls;

  const runClient = async (index: number): Promise<void> => {
    const random = mulberry32(seed * 7919 + index);
    const client: Client = { call: 0, observed: new Map(), shown: new Map() };
    const ledger = createLedger(
      faulty(truth, random, { rate: faults, staleLoads }, client),
      scheduledEnv(scheduler, random),
    );
    const sent: { stream: string; attempt: AppendRequest }[] = [];
    for (let n = 0; n < appends; n++) {
      const roll = random();
      if (roll < 0.06) {
        await redactOne(ledger, names[Math.floor(random() * names.length)]!, random, {
          client,
          truth,
          outcomes,
          nextCall,
        });
        continue;
      }
      const resend =
        sent.length > 0 && roll < 0.16 ? sent[Math.floor(random() * sent.length)] : undefined;
      const stream = resend?.stream ?? names[Math.floor(random() * names.length)]!;
      const fresh = resend ? undefined : await request(ledger, stream, `c${index}-${n}`, random);
      const attempt = resend?.attempt ?? fresh!.attempt;
      const { writeId } = attempt;
      sizes.set(writeId, attempt.entries.length + (attempt.seal ? 1 : 0));
      if (!resend) sent.push({ stream, attempt });
      const fenceSeen = fresh?.atHead ? client.observed.get(stream) : undefined;
      for (let retry = 0; retry < 50; retry++) {
        client.call = nextCall();
        if (retry > 0) truth.count("caller:retried");
        try {
          const result = await ledger.append(stream, attempt);
          outcomes.push({
            stream,
            writeId,
            call: client.call,
            kind: result.kind,
            clock: scheduler.clock,
            fenceSeen,
            ...positions(result),
          });
          truth.count(`result:${result.kind}`);
          if (result.kind === "ok" && result.replayed) truth.count("result:replayed");
          break;
        } catch (error) {
          if (!isLedgerError(error) || (error.code !== "ambiguous" && error.code !== "unavailable"))
            throw error;
          outcomes.push({
            stream,
            writeId,
            call: client.call,
            kind: error.code,
            clock: scheduler.clock,
            fenceSeen,
          });
          truth.count(`thrown:${error.code}`);
        }
      }
    }
  };

  const stop = new AbortController();
  let finished = 0;
  let readerDone = false;
  const writers = Promise.all(
    Array.from({ length: clients }, (_, index) => runClient(index).finally(() => finished++)),
  );
  const reader = runReader(truth, mulberry32(seed * 104729), stop.signal, {
    faults,
    retention,
  }).finally(() => {
    readerDone = true;
  });
  const chaos = replica
    ? () => {
        const roll = scheduler.random();
        if (roll < faults / 40) {
          replica.checkpoint();
          truth.durable = new Set(truth.live);
          truth.count("checkpoint");
        } else if (roll < faults / 20) {
          replica.failover();
          truth.live = new Set(truth.durable);
          truth.failovers++;
          truth.failoverClocks.push(scheduler.clock);
          truth.count("failover");
          scheduler.steps.push("failover");
        }
      }
    : undefined;
  await scheduler.drain(() => finished === clients, chaos);
  await writers;
  stop.abort();
  await scheduler.drain(() => readerDone);
  await reader;

  await checkInvariants(truth, names, sizes, outcomes);
  return { steps: scheduler.steps, outcomes: outcomes.map((o) => `${o.call}:${o.kind}`), counters };
}

/**
 * A fenced append at the head it reads, an unfenced one, a stale fence, a snapshot, or a seal.
 * `atHead` says the fence is exactly what the load returned, so a conflict for it needs a
 * reason.
 */
async function request(
  ledger: Ledger,
  stream: string,
  writeId: string,
  random: () => number,
): Promise<{ attempt: AppendRequest; atHead: boolean }> {
  const roll = random();
  const event: Proposed = { type: "sim.event", data: new TextEncoder().encode(writeId) };
  const withMeta: Proposed = { ...event, meta: new TextEncoder().encode("{}") };
  if (roll < 0.35)
    return { attempt: { expect: "any", entries: [event, withMeta], writeId }, atHead: false };
  const info = await ledger.info(stream).catch(() => null);
  const expect = info ? { next: info.next, lastHash: info.lastHash } : { next: 0 };
  const atHead = info !== null;
  if (roll < 0.45 && info) {
    return {
      attempt: {
        expect,
        entries: [{ ...event, type: "sim.snapshot" }],
        writeId,
        archivePrior: true,
      },
      atHead,
    };
  }
  if (roll < 0.5 && info && info.next > 0) {
    return {
      attempt: { expect: { next: info.next - 1 }, entries: [event], writeId },
      atHead: false,
    };
  }
  if (roll < 0.53 && info && !info.sealed)
    return { attempt: { expect, entries: [event], writeId, seal: true }, atHead };
  return { attempt: { expect, entries: [event], writeId }, atHead };
}

async function redactOne(
  ledger: Ledger,
  stream: string,
  random: () => number,
  run: { client: Client; truth: Truth; outcomes: Outcome[]; nextCall: () => number },
): Promise<void> {
  const { client, truth, outcomes } = run;
  const info = await ledger.info(stream).catch(() => null);
  if (!info || info.next === 0) return;
  const seq = info.lowWater + Math.floor(random() * (info.next - info.lowWater));
  client.call = run.nextCall();
  try {
    const result = await ledger.redact(stream, seq);
    outcomes.push({
      stream,
      writeId: `${REDACT}/${seq}`,
      call: client.call,
      kind: "redacted",
      clock: truth.scheduler.clock,
    });
    truth.count(result.kind === "redacted" ? "redacted" : `redact:${result.kind}`);
  } catch (error) {
    if (!isLedgerError(error) || error.code === "ambiguous" || error.code === "unavailable") {
      if (isLedgerError(error)) truth.count(`thrown:${error.code}`);
      else throw error;
      return;
    }
    // The ledger's own entries cannot be redacted; the roll may land on one.
    if (error.code !== "invalid-read") throw error;
  }
}

/**
 * A consumer following every partition with `wait`, holding its cursors through failovers.
 * Under a finite retention it sometimes sleeps past it, as a consumer that was down does.
 * Past a trim it does what the documented consumer does: forgets what it projected of the
 * partition and starts again from the oldest retained position.
 */
async function runReader(
  truth: Truth,
  random: () => number,
  stop: AbortSignal,
  { faults, retention }: { faults: number; retention: number },
): Promise<void> {
  const client: Client = { call: 0, observed: new Map(), shown: new Map() };
  const env = scheduledEnv(truth.scheduler, random);
  const ledger = createLedger(faulty(truth, random, { rate: faults / 4 }, client), env);
  const naps = Number.isFinite(retention);
  const cursors = new Map<Partition, Cursor | null>(
    Array.from({ length: truth.store.partitions }, (_, p) => [p, null]),
  );
  const seen = new Set<string>();
  const lastSeq = new Map<string, { seq: number; segment: number }>();
  const segmentOf = (storedAt: number) =>
    truth.failoverClocks.filter((clock) => clock < storedAt).length;
  const rebuild = (partition: Partition, from: Cursor) => {
    for (const key of seen)
      if (partitionOf(key.split("|")[0]!, truth.store.partitions) === partition) seen.delete(key);
    for (const stream of lastSeq.keys())
      if (partitionOf(stream, truth.store.partitions) === partition) lastSeq.delete(stream);
    cursors.set(partition, from);
  };
  try {
    while (!stop.aborted) {
      if (naps && random() < 0.05) await env.sleep!(retention + 1, stop);
      let ready: Partition[];
      try {
        ready = await ledger.wait(cursors, stop);
      } catch (error) {
        if (stop.aborted) break;
        if (error instanceof LedgerCursorStale) {
          cursors.set(error.partition!, error.resumeFrom);
          truth.count("reader:stale");
          continue;
        }
        if (isLedgerError(error) && error.code === "unavailable") continue;
        throw error;
      }
      for (const partition of ready) {
        let page;
        try {
          page = await ledger.readAll(partition, cursors.get(partition) ?? null, {
            limit: 1 + Math.floor(random() * 5),
          });
        } catch (error) {
          if (error instanceof LedgerCursorStale) {
            cursors.set(partition, error.resumeFrom);
            truth.count("reader:stale");
            continue;
          }
          if (isLedgerError(error) && error.code === "unavailable") continue;
          throw error;
        }
        if (page.kind === "trimmed") {
          rebuild(partition, page.from);
          truth.count("reader:trimmed");
          continue;
        }
        truth.count("reader:page");
        for (const entry of page.entries) {
          const key = `${entry.stream}|${entry.seq}|${entry.storedAt}`;
          if (seen.has(key)) truth.violations.push(`reader: ${key} delivered twice`);
          seen.add(key);
          const segment = segmentOf(entry.storedAt);
          const last = lastSeq.get(entry.stream);
          if (last && last.segment === segment && entry.seq <= last.seq) {
            truth.violations.push(
              `reader: ${entry.stream}#${entry.seq} after #${last.seq} within one epoch`,
            );
          }
          lastSeq.set(entry.stream, { seq: entry.seq, segment });
        }
        cursors.set(partition, page.next);
      }
    }
  } finally {
    await ledger[Symbol.asyncDispose]();
  }
}

const positions = (result: { kind: string; first?: number; last?: number }) =>
  result.kind === "ok" ? { first: result.first, last: result.last } : {};
