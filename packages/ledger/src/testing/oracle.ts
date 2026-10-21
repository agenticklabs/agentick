import { expect } from "vitest";

import { sha256 } from "../chain.js";
import {
  REDACT,
  RESERVED_PREFIX,
  SEAL,
  type Entry,
  type Ledger,
  type StreamInfo,
} from "../contract.js";
import { createLedger } from "../engine.js";
import type { Landing, Truth } from "./faults.js";
import { drainFeed, foldChain } from "./shared.js";

/** What one call produced, with what the client knew when it asked. */
export interface Outcome {
  readonly stream: string;
  readonly writeId: string;
  readonly call: number;
  readonly kind: string;
  readonly first?: number;
  readonly last?: number;
  /** The scheduler clock when the result was produced. */
  readonly clock: number;
  /** For a request fenced on the head its load returned: what that load had seen. */
  readonly fenceSeen?: { landings: number; failovers: number };
}

/** What the oracle reads once the feed is quiet. */
interface Evidence {
  readonly truth: Truth;
  readonly ledger: Ledger;
  /** Every partition's feed, by stream. */
  readonly feed: ReadonlyMap<string, readonly Entry[]>;
  /** Every stream's head, as the oracle's ledger read it. */
  readonly heads: ReadonlyMap<string, StreamInfo | null>;
  readonly sizes: ReadonlyMap<string, number>;
  readonly outcomes: readonly Outcome[];
  /** Whether the feed must still hold something stamped at `clock`. */
  retained(clock: number): boolean;
}

/**
 * The contract, checked on what is left after the faults, as named rules that mirror the
 * models' invariants. Landings are identified by `(writeId, storedAt)`, so a lost landing and
 * a re-landed writeId are never confused, and durability is exact: what the store must hold is
 * `truth.live`.
 */
export async function checkInvariants(
  truth: Truth,
  names: readonly string[],
  sizes: ReadonlyMap<string, number>,
  outcomes: readonly Outcome[],
): Promise<void> {
  const { store, scheduler } = truth;
  await using ledger = createLedger(store, { hash, now: () => scheduler.clock });
  await quiesce(ledger);
  const heads = new Map<string, StreamInfo | null>();
  for (const stream of names) heads.set(stream, await ledger.info(stream));
  const evidence: Evidence = {
    truth,
    ledger,
    feed: await readFeeds(ledger),
    heads,
    sizes,
    outcomes,
    retained: (clock) => clock > scheduler.clock - store.guarantees.retention,
  };

  for (const violation of truth.violations) expect.fail(violation);
  landingsSurvive(evidence);
  for (const stream of names) {
    feedIsDense(evidence, stream);
    oncePerWriteId(evidence, stream);
    dataMatchesHash(evidence, stream);
    resultsAreTruthful(evidence, stream);
    await sealedIsFinal(evidence, stream);
    await chainIntact(evidence, stream);
  }
}

const hash = sha256();

/** `EngineOverStore.tla` `NoFalseConflict`/`TruthfulUnavailable` in the large: every live landing is in the feed at its positions, no lost one is. */
function landingsSurvive({ truth, feed, retained }: Evidence): void {
  const byLanding = new Map<string, Entry[]>();
  for (const entries of feed.values())
    for (const entry of entries) {
      const key = `${entry.stream}|${entry.writeId}|${entry.storedAt}`;
      byLanding.set(key, [...(byLanding.get(key) ?? []), entry]);
    }
  const keyOf = (landing: Landing) => `${landing.stream}|${landing.writeId}|${landing.clock}`;
  for (const landing of truth.landings) {
    const found = byLanding.get(keyOf(landing));
    const what = `${landing.stream}: ${landing.writeId} landed at clock ${landing.clock} (call ${landing.call})`;
    if (truth.live.has(landing)) {
      if (!retained(landing.clock)) continue;
      expect(
        found?.map((e) => e.seq),
        `${what}: must survive at its positions`,
      ).toEqual(Array.from({ length: landing.size }, (_, i) => landing.first + i));
    } else {
      expect(found, `${what}: was lost to a failover and must not be in the feed`).toBeUndefined();
    }
  }
}

/** `FeedSequencer.tla` `PositionsDense`/`FeedKeepsStreamOrder`: every retained position once, in order. */
function feedIsDense({ feed, heads }: Evidence, stream: string): void {
  const next = heads.get(stream)?.next ?? 0;
  const delivered = feed.get(stream) ?? [];
  const from = delivered[0]?.seq ?? next;
  expect(
    delivered.map((e) => e.seq),
    `${stream}: the feed delivers every retained position once, in order`,
  ).toEqual(Array.from({ length: next - from }, (_, i) => from + i));
}

/** `Ledger.tla` `AtMostOncePerWriteId`/`AtomicBatch`: a writeId is one contiguous append, and one that was asked for. */
function oncePerWriteId({ feed, sizes }: Evidence, stream: string): void {
  const delivered = feed.get(stream) ?? [];
  const from = delivered[0]?.seq;
  for (const [writeId, entries] of byWriteId(delivered)) {
    if (writeId.startsWith(RESERVED_PREFIX)) continue;
    expect(sizes.has(writeId), `${stream}: ${writeId} landed without being asked`).toBe(true);
    const whole = entries.length === sizes.get(writeId) || entries[0]!.seq === from;
    expect(whole, `${stream}: ${writeId} landed as one append`).toBe(true);
    expect(
      entries.map((e) => e.seq),
      `${stream}: ${writeId} landed once, as one contiguous append`,
    ).toEqual(Array.from({ length: entries.length }, (_, i) => entries[0]!.seq + i));
  }
}

/** Concern 7 on the feed: the feed never hands out data that is not what its hash says. */
function dataMatchesHash({ feed }: Evidence, stream: string): void {
  for (const entry of feed.get(stream) ?? []) {
    if (entry.data !== null) {
      expect(hash(entry.data), `${stream}#${entry.seq}: data matches its hash`).toEqual(
        entry.dataHash,
      );
    }
  }
}

/**
 * `EngineOverStore.tla` `FenceIdentity`/`NoFalseConflict`/`TruthfulUnavailable`: an ok names a
 * landing that preceded it and, while it survives, its own entries; a refusal's own commits
 * never survived; a conflict for a fence taken from the head the stream still has needs a
 * reason.
 */
function resultsAreTruthful({ truth, feed, outcomes, retained }: Evidence, stream: string): void {
  const landed = byWriteId(feed.get(stream) ?? []);
  for (const outcome of outcomes.filter((o) => o.stream === stream)) {
    const what = `${stream}: ${outcome.writeId} (call ${outcome.call})`;
    if (outcome.kind === "ok") {
      const named = Array.from(
        { length: outcome.last! - outcome.first! + 1 },
        (_, i) => outcome.first! + i,
      );
      const before = truth.landings.filter(
        (l) => l.stream === stream && l.writeId === outcome.writeId && l.clock <= outcome.clock,
      );
      expect(before.length, `${what}: an ok names a landing that preceded it`).toBeGreaterThan(0);
      if (before.some((l) => truth.live.has(l) && retained(l.clock))) {
        expect(
          landed.get(outcome.writeId)?.map((e) => e.seq),
          `${what}: the ok names its own entries`,
        ).toEqual(named);
      }
    } else if (outcome.kind !== "ambiguous" && outcome.kind !== "redacted") {
      for (const landing of truth.landings.filter((l) => l.call === outcome.call)) {
        expect(
          truth.live.has(landing),
          `${what}: reported ${outcome.kind}, but its own commit landed and survived`,
        ).toBe(false);
      }
      if (outcome.kind === "conflict" && outcome.fenceSeen) {
        const since = truth.landings.filter((l) => l.stream === stream).length;
        const fresh =
          since === outcome.fenceSeen.landings && truth.failovers === outcome.fenceSeen.failovers;
        expect(
          fresh,
          `${what}: a conflict for a fence taken from the head the stream still has`,
        ).toBe(false);
      }
    }
  }
}

/**
 * `Ledger.tla` `SealedIsFinal`: at most one seal, only redactions after it, and the head agrees.
 * Judged on the stream's retained entries, since retention may have trimmed the feed's.
 */
async function sealedIsFinal({ ledger, heads }: Evidence, stream: string): Promise<void> {
  const head = heads.get(stream);
  if (!head) return;
  const retained = await readRetained(ledger, stream, head.lowWater);
  const seals = retained.filter((e) => e.type === SEAL);
  expect(seals.length, `${stream}: at most one seal`).toBeLessThanOrEqual(1);
  if (seals.length === 1) {
    const after = retained.filter((e) => e.seq > seals[0]!.seq);
    expect(
      after.every((e) => e.type === REDACT),
      `${stream}: only redactions follow the seal`,
    ).toBe(true);
  }
  expect(head.sealed, `${stream}: sealed iff a seal landed`).toBe(seals.length === 1);
}

/** The stream's entries from `from` to its head. */
async function readRetained(ledger: Ledger, stream: string, from: number): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (;;) {
    const read = await ledger.read(stream, from, 1000);
    if (read.kind !== "entries") throw new Error(`${stream}: archived below ${read.lowWater}`);
    entries.push(...read.entries);
    if (read.atHead) return entries;
    from = read.next;
  }
}

/** `EngineOverStore.tla` `ChainIntact`: the retained entries chain from the anchor to the head's hash. */
async function chainIntact({ ledger, heads }: Evidence, stream: string): Promise<void> {
  const info = heads.get(stream);
  if (!info) return;
  const page = await ledger.read(stream, info.lowWater, 100_000);
  if (page.kind !== "entries") throw new Error(`${stream}: archived below its own low-water mark`);
  const end = foldChain(hash, page.entries, info.anchor);
  expect(info.lastHash, `${stream}: the head's hash ends the chain`).toEqual(end);
}

function byWriteId(entries: readonly Entry[]): Map<string, Entry[]> {
  const grouped = new Map<string, Entry[]>();
  for (const entry of entries)
    grouped.set(entry.writeId, [...(grouped.get(entry.writeId) ?? []), entry]);
  return grouped;
}

/** Every partition's feed, once nothing is pending. */
async function readFeeds(ledger: Ledger): Promise<Map<string, Entry[]>> {
  const delivered = new Map<string, Entry[]>();
  for (let partition = 0; partition < ledger.partitions; partition++) {
    const { entries } = await drainFeed((cursor) =>
      ledger.readAll(partition, cursor, { limit: 1000 }),
    );
    for (const entry of entries)
      delivered.set(entry.stream, [...(delivered.get(entry.stream) ?? []), entry]);
  }
  return delivered;
}

async function quiesce(ledger: Ledger): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    const health = await ledger.health();
    if ([...health.partitions.values()].every((p) => p.pending === 0)) return;
    await Promise.resolve();
  }
  throw new Error("the feed never caught up");
}
