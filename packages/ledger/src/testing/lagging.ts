import { afterEach, describe, expect, it } from "vitest";

import type { Cursor, Entry, FeedPage, Partition, StoreHealth } from "../contract.js";
import { LedgerMisuse } from "../contract.js";
import { createLedger, DEFAULT_BUDGET, type LedgerEvent } from "../engine.js";
import type { LedgerStore } from "../store.js";
import { entriesPage, event, eventually, raced, type MakeStore } from "./shared.js";

export interface LaggingOptions {
  /** The store clock the lag is measured on. */
  readonly now: () => number;
  /** How long a committed row stays pending before it is sequenced; `Infinity` is a stopped sequencer. */
  readonly delay: number;
}

interface Lane {
  cursor: Cursor | null;
  rows: { readonly entry: Entry; readonly committedAt: number }[];
  /** Rows below this are sequenced: readable, and a wakeup. */
  sequenced: number;
  sequencedAt: number;
}

/**
 * A store whose feed trails its commits by `delay`, as a durable store's sequencer does: the
 * base's feed is drained into pending rows at commit, and a row becomes a position only once
 * the delay has passed on the store clock, checked on the wrapper's own calls. Cursors are the
 * wrapper's; retention and failover are the base's and are not modelled here, so use it over
 * a base with infinite retention. It is what proves `wait`, `caughtUp`, `lagMs` and `health`
 * mean sequenced positions (DESIGN.md concerns 3, 6, 12).
 */
export function lagging(base: LedgerStore, { now, delay }: LaggingOptions): LedgerStore {
  const lanes: Lane[] = Array.from({ length: base.partitions }, () => ({
    cursor: null,
    rows: [],
    sequenced: 0,
    sequencedAt: 0,
  }));
  const waiters = new Set<{ readonly partitions: ReadonlySet<Partition>; wake(): void }>();
  const encode = (partition: Partition, at: number): Cursor =>
    `lag:${base.guarantees.storeId}:${partition}:${at}` as Cursor;
  const positionOf = (cursor: Cursor | null, partition: Partition): number => {
    if (cursor === null) return 0;
    const parts = /^lag:([^:]+):(\d+):(\d+)$/.exec(cursor);
    if (!parts || parts[1] !== base.guarantees.storeId || Number(parts[2]) !== partition) {
      throw new LedgerMisuse("invalid-cursor", `${cursor} is not a cursor of this feed`, {
        partition,
      });
    }
    const at = Number(parts[3]);
    if (at > lanes[partition]!.sequenced) {
      throw new LedgerMisuse("invalid-cursor", `${cursor} is past the feed's end`, { partition });
    }
    return at;
  };

  /** Drain new commits into pending rows, then sequence what the delay admits; wake waiters on progress. */
  const sync = async (partition: Partition): Promise<void> => {
    const lane = lanes[partition]!;
    const at = now();
    for (;;) {
      const page = await base.readPartition(partition, lane.cursor, { limit: 1000 });
      if (page.kind === "trimmed") {
        lane.cursor = page.from;
        continue;
      }
      for (const entry of page.entries) lane.rows.push({ entry, committedAt: at });
      lane.cursor = page.next;
      if (page.caughtUp) break;
    }
    const before = lane.sequenced;
    while (
      lane.sequenced < lane.rows.length &&
      lane.rows[lane.sequenced]!.committedAt + delay <= at
    ) {
      lane.sequenced++;
    }
    if (lane.sequenced > before) {
      lane.sequencedAt = at;
      for (const waiter of waiters) if (waiter.partitions.has(partition)) waiter.wake();
    }
  };
  const syncAll = async (which: Iterable<Partition>): Promise<void> => {
    for (const partition of new Set(which)) await sync(partition);
  };
  const behind = (cursors: ReadonlyMap<Partition, Cursor | null>): Partition[] =>
    [...cursors].flatMap(([partition, cursor]) =>
      positionOf(cursor, partition) < lanes[partition]!.sequenced ? [partition] : [],
    );

  return {
    backend: `lagging ${base.backend}`,
    partitions: base.partitions,
    guarantees: base.guarantees,
    limits: base.limits,
    load: (stream, writeId) => base.load(stream, writeId),
    async commit(stream, ifHead, write) {
      const applied = await base.commit(stream, ifHead, write);
      if (applied) await sync(write.partition);
      return applied;
    },
    readStream: (stream, from, limit) => base.readStream(stream, from, limit),
    async readPartition(partition, cursor, { limit, prefix }): Promise<FeedPage> {
      await sync(partition);
      const lane = lanes[partition]!;
      let at = positionOf(cursor, partition);
      const entries: Entry[] = [];
      while (at < lane.sequenced && entries.length < limit) {
        const { entry } = lane.rows[at++]!;
        if (prefix === undefined || entry.stream.startsWith(prefix)) entries.push(entry);
      }
      const pending = lane.rows[lane.sequenced];
      return {
        kind: "entries",
        entries,
        next: encode(partition, at),
        caughtUp: at === lane.sequenced,
        lagMs: pending ? now() - pending.committedAt : 0,
      };
    },
    readStreams: (partition, after, limit) => base.readStreams(partition, after, limit),
    async end(partition) {
      await sync(partition);
      return encode(partition, lanes[partition]!.sequenced);
    },
    async behind(cursors) {
      await syncAll(cursors.keys());
      return behind(cursors);
    },
    // Arm, then check: a sequencing step between the two wakes the waiter it would otherwise miss.
    wait(cursors, signal) {
      return new Promise((resolve, reject) => {
        const waiter = { partitions: new Set(cursors.keys()), wake: () => done() };
        const done = () => {
          waiters.delete(waiter);
          signal.removeEventListener("abort", done);
          resolve();
        };
        waiters.add(waiter);
        signal.addEventListener("abort", done);
        syncAll(cursors.keys()).then(
          () => {
            if (signal.aborted || behind(cursors).length > 0) done();
          },
          (error: unknown) => {
            waiters.delete(waiter);
            reject(error as Error);
          },
        );
      });
    },
    async health(): Promise<StoreHealth> {
      await syncAll(lanes.keys());
      const health = await base.health();
      return {
        ...health,
        partitions: new Map(
          lanes.map((lane, partition) => {
            const pending = lane.rows[lane.sequenced];
            return [
              partition,
              {
                pending: lane.rows.length - lane.sequenced,
                lagMs: pending ? now() - pending.committedAt : 0,
                sequencedAt: lane.sequencedAt,
              },
            ];
          }),
        ),
      };
    },
    [Symbol.asyncDispose]: () => base[Symbol.asyncDispose](),
  };
}

/**
 * What a lagging feed must mean to the engine and a reader: a commit is not a position until
 * sequenced; `wait` does not spin on it; `caughtUp`, `lagMs` and `health` say so; a stopped
 * sequencer is visible.
 */
export function runLaggingConformance(label: string, makeStore: MakeStore): void {
  describe(`${label}: over a lagging feed`, () => {
    let now = 1_000;
    const open: AsyncDisposable[] = [];
    afterEach(async () => {
      for (const resource of open.splice(0)) await resource[Symbol.asyncDispose]();
      now = 1_000;
    });
    const over = async (delay: number, observe?: (event: LedgerEvent) => void) => {
      const base = await makeStore({
        partitions: 1,
        now: () => now,
        retention: Number.POSITIVE_INFINITY,
      });
      const store = lagging(base, { now: () => now, delay });
      const ledger = createLedger(store, {
        now: () => now,
        observe,
        budget: { ...DEFAULT_BUDGET, pollMs: 10 },
      });
      open.push(ledger);
      return { ledger, store };
    };
    const one = { expect: "any" as const, entries: [event("a")], writeId: "w-1" };

    it("reports a commit as pending, not a position, until the delay has passed", async () => {
      const { ledger } = await over(50);
      await ledger.append("s/a", one);
      const before = entriesPage(await ledger.readAll(0, null));
      expect(before).toMatchObject({ entries: [], caughtUp: true });
      expect(before.lagMs).toBe(0);
      now += 20;
      expect(entriesPage(await ledger.readAll(0, null)).lagMs).toBe(20);
      expect((await ledger.health()).partitions.get(0)).toMatchObject({ pending: 1, lagMs: 20 });
      now += 30;
      const after = entriesPage(await ledger.readAll(0, null));
      expect(after.entries.map((e) => e.writeId)).toEqual(["w-1"]);
      expect(after).toMatchObject({ caughtUp: true, lagMs: 0 });
      expect((await ledger.health()).partitions.get(0)).toMatchObject({
        pending: 0,
        lagMs: 0,
        sequencedAt: now,
      });
    });

    it("does not wake, or spin, for a pending row; wakes once it is sequenced", async () => {
      const behinds: number[] = [];
      const { ledger, store } = await over(50, (e) => {
        if (e.kind === "waitArmed") behinds.push(e.callId);
      });
      const next = entriesPage(await ledger.readAll(0, null)).next;
      await ledger.append("s/a", one);
      const waiting = ledger.wait(new Map([[0, next]]));
      expect(await raced(waiting, 50)).toBe("timeout");
      expect(behinds).toHaveLength(1);
      now += 50;
      await store.health();
      expect(await raced(waiting)).toBe("woken");
      expect(await waiting).toEqual([0]);
      expect(behinds).toHaveLength(1);
    });

    it("shows a stopped sequencer in health: pending rows, growing lag, a stale sequencedAt", async () => {
      const { ledger } = await over(Number.POSITIVE_INFINITY);
      await ledger.append("s/a", one);
      now += 1_000;
      await ledger.append("s/a", { ...one, writeId: "w-2" });
      now += 1_000;
      const health = await ledger.health();
      expect(health.partitions.get(0)).toEqual({ pending: 2, lagMs: 2_000, sequencedAt: 0 });
      expect(entriesPage(await ledger.readAll(0, null))).toMatchObject({
        entries: [],
        caughtUp: true,
        lagMs: 2_000,
      });
      expect(
        await ledger.wait(new Map([[0, null]]), AbortSignal.timeout(30)).catch(() => "none"),
      ).toBe("none");
    });

    it("sequences in commit order, so the feed keeps the contract's promises", async () => {
      const { ledger } = await over(10);
      for (const id of ["1", "2", "3"]) {
        await ledger.append("s/a", { ...one, writeId: `w-${id}` });
        now += 1;
      }
      now += 10;
      const page = await eventually(async () => {
        const page = entriesPage(await ledger.readAll(0, null));
        expect(page.entries).toHaveLength(3);
        return page;
      });
      expect(page.entries.map((e) => e.seq)).toEqual([0, 1, 2]);
    });
  });
}
