import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { batchDigest, chain, frameDigest, genesis, sha256 } from "../chain.js";
import {
  LedgerCursorStale,
  REDACT,
  type Cursor,
  type Entry,
  type Head,
  type Partition,
  type StreamName,
} from "../contract.js";
import { emptyHead } from "../head.js";
import { DEFAULT_LIMITS } from "../limits.js";
import { compareStreamNames } from "../names.js";
import { partitionOf } from "../partition.js";
import type { HeadId, LedgerStore, Receipt, Write } from "../store.js";
import {
  decode,
  drainFeed,
  durable,
  encode,
  entriesPage,
  eventually,
  lossy,
  raced,
  sharedPartitionNames,
  type MakeStore,
} from "./shared.js";

const hash = sha256();

/**
 * The store seam, tested directly: each test is one obligation of `LedgerStore`, grouped by
 * the DESIGN.md concern it serves. The engine's lanes and copies hide these from the
 * contract tests, which is why a store that fails here can still pass them. A test for a
 * capability the store lacks (`Lossy`, `Durable`, `wait`, `fence`) skips and says so.
 */
export function runLedgerStoreSeamConformance(label: string, makeStore: MakeStore): void {
  describe(`${label}: store seam`, () => {
    let store: LedgerStore;
    const fresh = () =>
      makeStore({ partitions: 4, now: Date.now, retention: Number.POSITIVE_INFINITY });
    beforeEach(async () => {
      store = await fresh();
    });
    afterEach(() => store[Symbol.asyncDispose]());

    const partition = (stream: StreamName): Partition => partitionOf(stream, store.partitions);
    const land = async (stream: StreamName, writeId: string, texts: string[]): Promise<Head> => {
      const { ifHead, write } = await propose(store, stream, writeId, texts);
      expect(await store.commit(stream, ifHead, write)).toBe(true);
      return (await store.load(stream)).head!;
    };
    const rows = (stream: StreamName, prefix?: string, limit = 1000): Promise<Entry[]> =>
      drainFeed((cursor) => store.readPartition(partition(stream), cursor, { limit, prefix })).then(
        ({ entries }) => entries.filter((e) => e.stream === stream),
      );
    /** The feed's entries of one stream, once the feed holds every position the stream's head has. */
    const feedOf = (stream: StreamName, prefix?: string, limit?: number): Promise<Entry[]> =>
      eventually(async () => {
        const seen = await rows(stream, prefix, limit);
        const next = (await store.load(stream)).head?.next ?? 0;
        const expected = prefix === undefined || stream.startsWith(prefix) ? next : 0;
        expect(seen.length, `${stream}: the feed has caught up`).toBe(expected);
        return seen;
      });

    describe("declarations", () => {
      it("declares entry and batch limits no lower than the portable floor", () => {
        for (const key of ["entryBytes", "batchEntries", "batchBytes"] as const) {
          expect(store.limits[key], key).toBeGreaterThanOrEqual(DEFAULT_LIMITS[key]);
        }
        expect(store.limits.streamBytesSoft).toBeLessThanOrEqual(store.limits.streamBytes);
        expect(store.limits.streamEntriesSoft).toBeLessThanOrEqual(store.limits.streamEntries);
      });

      it("declares a store id, its formats, and the format it creates streams with", () => {
        const { storeId, formats } = store.guarantees;
        expect(storeId.length).toBeGreaterThan(0);
        expect(formats.reads).toContain(formats.writes);
      });

      it("returns one epoch from load and readStream, and stamps new streams and their receipts with its writing format", async () => {
        const { epoch } = await store.load("s/a");
        expect(Number.isSafeInteger(epoch)).toBe(true);
        expect((await store.readStream("s/a", 0, 1)).epoch).toBe(epoch);
        await land("s/a", "w-0", ["a"]);
        const { head, receipt } = await store.load("s/a", "w-0");
        expect(head!.format).toBe(store.guarantees.formats.writes);
        expect(receipt!.format).toBe(store.guarantees.formats.writes);
      });

      it("reports its health as the contract's levels", async () => {
        const health = await store.health();
        expect(health.epoch.size).toBe(store.partitions);
        expect(health.partitions.size).toBe(store.partitions);
        expect(health.reclaimBacklog).toBeGreaterThanOrEqual(0);
        expect(health.sweptAt === null || Number.isFinite(health.sweptAt)).toBe(true);
        expect(health.schema.length).toBeGreaterThan(0);
      });

      it("moves a partition's sequencedAt once it sequences a commit", async () => {
        const p = partition("s/a");
        const before = (await store.health()).partitions.get(p)!.sequencedAt;
        await land("s/a", "w-0", ["a"]);
        const [entry] = (await store.readStream("s/a", 0, 1)).entries;
        await eventually(async () => {
          const after = (await store.health()).partitions.get(p)!.sequencedAt;
          expect(after).toBeGreaterThanOrEqual(before);
          expect(after).toBeGreaterThanOrEqual(entry!.storedAt);
        });
      });
    });

    describe("identity: the compare-and-set names the world, the length and the prefix", () => {
      it("creates a stream only from the empty head", async () => {
        const { ifHead, write } = await propose(store, "s/a", "w-1", ["a"]);
        expect(await store.commit("s/a", ifHead, write)).toBe(true);
        expect(await store.commit("s/a", ifHead, write)).toBe(false);
        expect((await store.load("s/a")).head?.next).toBe(1);
      });

      it("compares lastHash as well as next", async () => {
        const head = await land("s/a", "w-0", ["a"]);
        const { ifHead, write } = await propose(store, "s/a", "w-1", ["b"]);
        const forged: HeadId = { ...ifHead, lastHash: new Uint8Array(32).fill(9) };
        expect(await store.commit("s/a", forged, write)).toBe(false);
        expect((await store.load("s/a", "w-1")).receipt).toBeNull();
        expect((await store.load("s/a")).head!.lastHash).toEqual(head.lastHash);
      });

      it("refuses a commit planned in another epoch", async () => {
        const { ifHead, write } = await propose(store, "s/a", "w-1", ["a"]);
        const other = { ...ifHead, epoch: ifHead.epoch + 1 };
        expect(await store.commit("s/a", other, write)).toBe(false);
        expect((await store.load("s/a")).head).toBeNull();
      });

      it("refuses a commit planned before a failover, and moves the epoch on", async ({ skip }) => {
        const store2 = lossy(store);
        if (!store2) return skip("the store is not Lossy");
        const { epoch } = await store.load("s/a");
        const { ifHead, write } = await propose(store, "s/a", "w-1", ["a"]);
        store2.checkpoint();
        store2.failover();
        expect((await store.load("s/a")).epoch).toBe(epoch + 1);
        expect(await store.commit("s/a", ifHead, write)).toBe(false);
        expect((await store.load("s/a")).head).toBeNull();
      });

      it("fences one partition without touching the others, and keeps every cursor valid", async ({
        skip,
      }) => {
        if (!store.fence) return skip("the store has no fence");
        const p = partition("s/a");
        await land("s/a", "w-0", ["a"]);
        const { next: atEnd } = await eventually(() =>
          drainFeed((c) => store.readPartition(p, c, { limit: 10 })),
        );
        const before = await store.load("s/a");
        const others = Array.from({ length: store.partitions }, (_, i) => i).filter((i) => i !== p);
        const otherEpochs = (await store.health()).epoch;
        const { ifHead, write } = await propose(store, "s/a", "w-1", ["a"]);
        expect(await store.fence(p)).toBe(before.epoch + 1);
        expect(await store.commit("s/a", ifHead, write)).toBe(false);
        const after = (await store.health()).epoch;
        for (const other of others) expect(after.get(other)).toBe(otherEpochs.get(other));
        expect(await store.readPartition(p, atEnd, { limit: 10 })).toMatchObject({
          kind: "entries",
          entries: [],
          caughtUp: true,
        });
      });

      it("scopes receipts to their stream", async () => {
        await land("s/a", "w", ["a"]);
        expect((await store.load("s/b", "w")).receipt).toBeNull();
        await land("s/b", "w", ["b"]);
        expect((await store.load("s/a", "w")).receipt?.first).toBe(0);
        expect((await store.load("s/b", "w")).receipt?.first).toBe(0);
      });
    });

    describe("atomicity: one conditional step", () => {
      it("lets exactly one of many concurrent commits from one head land", async () => {
        await land("s/a", "w-0", ["a"]);
        const proposals = await Promise.all(
          Array.from({ length: 10 }, (_, i) => propose(store, "s/a", `w-${i + 1}`, ["x", "y"])),
        );
        const landed = await Promise.all(
          proposals.map(({ ifHead, write }) => store.commit("s/a", ifHead, write)),
        );
        expect(landed.filter(Boolean)).toHaveLength(1);
        const { head, entries } = await store.readStream("s/a", 0, 100);
        expect(head?.next).toBe(3);
        expect(entries.map((e) => e.seq)).toEqual([0, 1, 2]);
        expect((await feedOf("s/a")).map((e) => e.seq)).toEqual([0, 1, 2]);
      });

      it("leaves no trace of a refused commit", async () => {
        await land("s/a", "w-0", ["a"]);
        const { ifHead, write } = await propose(store, "s/a", "w-1", ["b"]);
        expect(await store.commit("s/a", { ...ifHead, next: 7 }, write)).toBe(false);
        expect((await store.load("s/a", "w-1")).receipt).toBeNull();
        expect((await store.readStream("s/a", 0, 100)).entries).toHaveLength(1);
        expect((await feedOf("s/a")).map((e) => e.writeId)).toEqual(["w-0"]);
      });

      it("stamps storedAt itself, non-decreasing within a partition", async () => {
        const before = Date.now() - 1;
        await land("s/a", "w-0", ["a"]);
        await land("s/a", "w-1", ["b"]);
        const [first, second] = (await store.readStream("s/a", 0, 2)).entries;
        expect(first!.storedAt).toBeGreaterThanOrEqual(before);
        expect(first!.storedAt).toBeLessThanOrEqual(Date.now() + 1);
        expect(second!.storedAt).toBeGreaterThanOrEqual(first!.storedAt);
      });

      it("records a redaction in the same step as its audit entry", async () => {
        await land("s/a", "w-0", ["secret"]);
        const { ifHead, write } = await propose(store, "s/a", `${REDACT}/0`, ["{}"], {
          redact: 0,
        });
        expect(await store.commit("s/a", ifHead, write)).toBe(true);
        const { entries } = await store.readStream("s/a", 0, 2);
        expect(entries[0]!.data).toBeNull();
        expect(entries[0]!.dataHash).toEqual(hash(encode("secret")));
        expect(entries[1]!.writeId).toBe(`${REDACT}/0`);
        expect((await feedOf("s/a"))[0]!.data).toBeNull();
      });
    });

    describe("visibility: head reads are one consistent read; the feed never skips", () => {
      it("loads a head and its receipt together, even while the append lands", async () => {
        for (let i = 0; i < 30; i++) {
          const stream = `race/${i}`;
          const { ifHead, write } = await propose(store, stream, "w", ["a"]);
          const loading = store.load(stream, "w");
          for (let n = i % 5; n > 0; n--) await Promise.resolve();
          const committing = store.commit(stream, ifHead, write);
          const [{ head, receipt }] = await Promise.all([loading, committing]);
          expect(
            head === null,
            `${stream}: head ${head?.next} with receipt ${receipt?.writeId}`,
          ).toBe(receipt === null);
        }
      });

      it("reads a slice, its head and its predecessor hash together", async () => {
        for (let i = 0; i < 30; i++) {
          const stream = `race/${i}`;
          const { ifHead, write } = await propose(store, stream, "w", ["a", "b"]);
          const reading = store.readStream(stream, 0, 10);
          for (let n = i % 5; n > 0; n--) await Promise.resolve();
          const committing = store.commit(stream, ifHead, write);
          const [{ head, entries, prevHash }] = await Promise.all([reading, committing]);
          expect(entries).toHaveLength(head?.next ?? 0);
          expect(prevHash).toEqual(genesis());
        }
        await land("s/a", "w-0", ["a", "b", "c"]);
        const slice = await store.readStream("s/a", 2, 1);
        expect(slice.prevHash).toEqual((await store.readStream("s/a", 1, 1)).entries[0]!.hash);
      });

      it("never skips a matching entry on a filtered page, whatever the limit", async () => {
        const [a, b] = sharedPartitionNames(partition);
        for (let i = 0; i < 20; i++) await land(i % 2 === 0 ? a : b, `w-${i}`, [`${i}`]);
        expect((await feedOf(a, "a/", 1)).map((e) => e.seq)).toEqual(
          Array.from({ length: 10 }, (_, i) => i),
        );
        expect(await feedOf(b, "a/", 1)).toEqual([]);
      });

      it("places an append that started after another returned at a greater position", async () => {
        const [a, b] = sharedPartitionNames(partition);
        await land(a, "w-a", ["a"]);
        await land(b, "w-b", ["b"]);
        await land(a, "w-a2", ["a2"]);
        const { entries } = await eventually(() =>
          drainFeed((c) => store.readPartition(partition(a), c, { limit: 100 })),
        );
        const order = entries.filter((e) => [a, b].includes(e.stream)).map((e) => e.writeId);
        expect(order).toEqual(["w-a", "w-b", "w-a2"]);
      });

      it("reads nothing, and is not behind, on a partition nothing was committed to", async () => {
        const p = partition("s/a");
        expect(await store.readPartition(p, null, { limit: 10 })).toMatchObject({
          kind: "entries",
          entries: [],
          caughtUp: true,
        });
        expect(await store.behind(new Map([[p, null]]))).toEqual([]);
      });

      it("end is the cursor after the last sequenced position: empty and caught up until a later commit", async () => {
        const p = partition("s/a");
        const empty = await store.end(p);
        expect(await store.readPartition(p, empty, { limit: 10 })).toMatchObject({
          kind: "entries",
          entries: [],
          caughtUp: true,
        });
        expect(await store.behind(new Map([[p, empty]]))).toEqual([]);
        await land("s/a", "w-end", ["x"]);
        await eventually(async () =>
          expect(await store.behind(new Map([[p, empty]]))).toEqual([p]),
        );
        const now = await store.end(p);
        expect(await store.behind(new Map([[p, now]]))).toEqual([]);
        expect(await store.readPartition(p, now, { limit: 10 })).toMatchObject({
          kind: "entries",
          entries: [],
          caughtUp: true,
        });
      });

      it("lists every stream of a partition exactly once, in code-point order", async () => {
        const p = partition("s/a");
        const names = ["s/a", "s/é", "s/ﬁ", "s/\u{1F600}", "s/z"].filter(
          (name) => partition(name) === p,
        );
        for (const name of names) await land(name, "w", ["x"]);
        const listing = await store.readStreams(p, null, 100);
        const mine = listing.names.filter((name) => names.includes(name));
        expect(mine).toEqual([...names].sort(compareStreamNames));
        expect(listing.atEnd).toBe(true);
        const paged = await store.readStreams(p, null, 1);
        expect(paged.names).toHaveLength(1);
        expect(paged.atEnd).toBe(false);
        const [first] = mine;
        const after = await store.readStreams(p, first!, 100);
        expect(after.names).not.toContain(first);
        expect(after.names.filter((name) => names.includes(name))).toEqual(mine.slice(1));
        expect(await store.readStreams((p + 1) % store.partitions, null, 100)).toMatchObject({
          names: expect.not.arrayContaining(names),
        });
      });

      it("lists a stream iff load would see it, during a racing commit", async () => {
        for (let i = 0; i < 20; i++) {
          const stream = `race/${i}`;
          const { ifHead, write } = await propose(store, stream, "w", ["a"]);
          const listing = store.readStreams(partition(stream), null, 1000);
          for (let n = i % 5; n > 0; n--) await Promise.resolve();
          const committing = store.commit(stream, ifHead, write);
          const [names] = await Promise.all([listing.then((l) => l.names), committing]);
          const seen = names.includes(stream);
          const loaded = (await store.load(stream)).head !== null;
          expect(loaded || !seen, `${stream}: listed but not loadable`).toBe(true);
        }
      });
    });

    describe("identity across a failover: cursors", () => {
      it("reports a cursor past the fork as stale, and resumes from the fork", async ({ skip }) => {
        const store2 = lossy(store);
        if (!store2) return skip("the store is not Lossy");
        const p = partition("s/a");
        await land("s/a", "w-1", ["a"]);
        store2.checkpoint();
        await land("s/a", "w-2", ["b"]);
        const { next: past } = await eventually(async () => {
          const drained = await drainFeed((c) => store.readPartition(p, c, { limit: 100 }));
          expect(drained.entries.map((e) => e.writeId)).toEqual(["w-1", "w-2"]);
          return drained;
        });
        store2.failover();
        await land("s/a", "w-3", ["c"]);
        const stale = await store.readPartition(p, past, { limit: 100 }).catch((e: unknown) => e);
        expect(stale).toBeInstanceOf(LedgerCursorStale);
        const resumed = await eventually(() =>
          drainFeed(
            (c) => store.readPartition(p, c, { limit: 100 }),
            (stale as LedgerCursorStale).resumeFrom,
          ),
        );
        expect(resumed.entries.map((e) => e.writeId)).toEqual(["w-3"]);
        await expect(store.behind(new Map([[p, past]]))).rejects.toBeInstanceOf(LedgerCursorStale);
      });

      it("judges a cursor from two epochs ago against the lowest fork since, not the latest", async ({
        skip,
      }) => {
        const store2 = lossy(store);
        if (!store2) return skip("the store is not Lossy");
        const p = partition("s/a");
        const positionAfter = (count: number) =>
          eventually(async () => {
            const page = entriesPage(await store.readPartition(p, null, { limit: count }));
            expect(page.entries).toHaveLength(count);
            return page.next;
          });
        for (const id of ["1", "2", "3"]) await land("s/a", `w-${id}`, [id]);
        store2.checkpoint();
        for (const id of ["4", "5"]) await land("s/a", `w-${id}`, [id]);
        const atFour = await positionAfter(4);
        store2.failover(); // epoch 0 forked at 3: positions 3 and 4 are gone
        for (const id of ["4b", "5b"]) await land("s/a", `w-${id}`, [id]);
        store2.checkpoint();
        await land("s/a", "w-6b", ["6b"]);
        store2.failover(); // epoch 1 forked at 5, above the cursor
        const stale = await store.readPartition(p, atFour, { limit: 10 }).catch((e: unknown) => e);
        expect(stale).toBeInstanceOf(LedgerCursorStale);
        const resumed = await store.readPartition(p, (stale as LedgerCursorStale).resumeFrom, {
          limit: 10,
        });
        expect(resumed.kind === "entries" && resumed.entries.map((e) => e.writeId)).toEqual([
          "w-4b",
          "w-5b",
        ]);
      });

      it("keeps a cursor below the fork valid, and one issued after the failover valid as the feed grows", async ({
        skip,
      }) => {
        const store2 = lossy(store);
        if (!store2) return skip("the store is not Lossy");
        const p = partition("s/a");
        await land("s/a", "w-1", ["a"]);
        const { next: below } = await eventually(() =>
          drainFeed((c) => store.readPartition(p, c, { limit: 1 })),
        );
        store2.checkpoint();
        store2.failover();
        expect((await store.readPartition(p, below, { limit: 10 })).kind).toBe("entries");
        await land("s/a", "w-2", ["b"]);
        const { next: after } = await eventually(() =>
          drainFeed((c) => store.readPartition(p, c, { limit: 10 })),
        );
        await land("s/a", "w-3", ["c"]);
        expect(
          await eventually(() => drainFeed((c) => store.readPartition(p, c, { limit: 10 }), after)),
        ).toMatchObject({
          entries: [expect.objectContaining({ writeId: "w-3" })],
        });
      });

      it("refuses a cursor of another store", async () => {
        const other = await fresh();
        try {
          const foreign = (await other.readPartition(0, null, { limit: 1 })) as { next: Cursor };
          await expect(store.readPartition(0, foreign.next, { limit: 1 })).rejects.toMatchObject({
            code: "invalid-cursor",
          });
        } finally {
          await other[Symbol.asyncDispose]();
        }
      });
    });

    describe("durability: the data outlives the handle", () => {
      it("serves the same identity, heads, entries, listing and cursors from a second handle", async ({
        skip,
      }) => {
        const store2 = durable(store);
        if (!store2) return skip("the store is not Durable");
        const p = partition("s/a");
        const head = await land("s/a", "w-0", ["a", "b"]);
        const { next: atEnd } = await eventually(() =>
          drainFeed((c) => store.readPartition(p, c, { limit: 10 })),
        );
        const again = await store2.reopen();
        try {
          expect(again.guarantees.storeId).toBe(store.guarantees.storeId);
          const loaded = await again.load("s/a", "w-0");
          expect(loaded.epoch).toBe((await store.load("s/a")).epoch);
          expect(loaded.head).toEqual(head);
          expect(loaded.receipt?.first).toBe(0);
          expect((await again.readStream("s/a", 0, 10)).entries.map((e) => decode(e.data))).toEqual(
            ["a", "b"],
          );
          expect((await again.readStreams(p, null, 10)).names).toContain("s/a");
          expect(await again.readPartition(p, atEnd, { limit: 10 })).toMatchObject({
            kind: "entries",
            entries: [],
            caughtUp: true,
          });
        } finally {
          await again[Symbol.asyncDispose]();
        }
      });

      it("agrees on the store's identity across handles opened together", async ({ skip }) => {
        const store2 = durable(store);
        if (!store2) return skip("the store is not Durable");
        const handles = await Promise.all([store2.reopen(), store2.reopen()]);
        try {
          for (const handle of handles)
            expect(handle.guarantees.storeId).toBe(store.guarantees.storeId);
        } finally {
          for (const handle of handles) await handle[Symbol.asyncDispose]();
        }
      });

      it("moves every epoch on when the backend's generation is lost, forking at the feed's end", async ({
        skip,
      }) => {
        const store2 = durable(store);
        if (!store2) return skip("the store is not Durable");
        const p = partition("s/a");
        await land("s/a", "w-0", ["a"]);
        const { next: atEnd } = await eventually(() =>
          drainFeed((c) => store.readPartition(p, c, { limit: 10 })),
        );
        const before = (await store.health()).epoch;
        await store2.loseGeneration();
        const after = (await store.health()).epoch;
        for (const [partition, epoch] of before) expect(after.get(partition)).toBe(epoch + 1);
        expect(await store.readPartition(p, atEnd, { limit: 10 })).toMatchObject({
          kind: "entries",
          entries: [],
          caughtUp: true,
        });
        expect((await store.load("s/a")).head?.next).toBe(1);
      });
    });

    describe("values", () => {
      it("keeps the head it was given, not the caller's object", async () => {
        const { ifHead, write } = await propose(store, "s/a", "w-0", ["a"]);
        const planned = write.head.lastHash.slice();
        await store.commit("s/a", ifHead, write);
        write.head.lastHash.fill(0);
        (write.head as { next: number }).next = 99;
        const { head } = await store.load("s/a");
        expect(head!.lastHash).toEqual(planned);
        expect(head!.next).toBe(1);
      });

      it("hands out values it no longer references", async () => {
        const { ifHead, write } = await propose(store, "s/a", "w-0", ["original"]);
        await store.commit("s/a", ifHead, write);
        const planned = write.head.lastHash.slice();
        const first = await store.load("s/a", "w-0");
        first.head!.lastHash.fill(1);
        first.receipt!.digest.fill(1);
        const again = await store.load("s/a", "w-0");
        expect(again.head!.lastHash).toEqual(planned);
        expect(again.receipt!.digest).toEqual(write.receipt.digest);
        const [entry] = (await store.readStream("s/a", 0, 1)).entries;
        expect(decode(entry!.data)).toBe("original");
        entry!.data!.fill(0);
        expect(decode((await store.readStream("s/a", 0, 1)).entries[0]!.data)).toBe("original");
      });
    });

    describe("wakeup: arm, then check", () => {
      it("resolves wait at once when a cursor is already behind", async ({ skip }) => {
        if (!store.wait) return skip("the store has no wait");
        await land("s/a", "w-0", ["a"]);
        const p = partition("s/a");
        await eventually(async () => {
          const controller = new AbortController();
          expect(await raced(store.wait!(new Map([[p, null]]), controller.signal), 200)).toBe(
            "woken",
          );
        });
      });

      it("wakes for a commit that lands after wait is armed, before any timeout", async ({
        skip,
      }) => {
        if (!store.wait) return skip("the store has no wait");
        const p = partition("s/a");
        const controller = new AbortController();
        const waiting = store.wait(new Map([[p, null]]), controller.signal);
        await land("s/a", "w-0", ["a"]);
        expect(await raced(waiting)).toBe("woken");
        expect(controller.signal.aborted).toBe(false);
      });

      it("does not wake for a cursor that is caught up, and resolves when the signal aborts", async ({
        skip,
      }) => {
        if (!store.wait) return skip("the store has no wait");
        const p = partition("s/a");
        await land("s/a", "w-0", ["a"]);
        const { next } = await eventually(() =>
          drainFeed((c) => store.readPartition(p, c, { limit: 10 })),
        );
        const controller = new AbortController();
        const waiting = store.wait(new Map([[p, next]]), controller.signal);
        expect(await raced(waiting, 100)).toBe("timeout");
        controller.abort();
        expect(await raced(waiting)).toBe("woken");
      });

      it("ends a pending wait and refuses commits once disposed", async () => {
        const p = partition("s/a");
        const { ifHead, write } = await propose(store, "s/a", "w-0", ["a"]);
        const waiting = store.wait?.(new Map([[p, null]]), new AbortController().signal);
        await store[Symbol.asyncDispose]();
        if (waiting) expect(await raced(waiting)).toBe("woken");
        await expect(store.commit("s/a", ifHead, write)).rejects.toMatchObject({
          code: "unavailable",
        });
        store = await fresh();
      });
    });
  });
}

/** A correctly chained write for `stream`, as the engine would plan it against its head. */
export async function propose(
  store: LedgerStore,
  stream: StreamName,
  writeId: string,
  texts: readonly string[],
  options: { readonly redact?: number } = {},
): Promise<{ ifHead: HeadId; write: Write }> {
  const { epoch, head } = await store.load(stream);
  const prev: Head = head ?? emptyHead(store.guarantees.formats.writes);
  const type = options.redact === undefined ? "seam.event" : REDACT;
  let lastHash = prev.lastHash;
  const frames: Uint8Array[] = [];
  const entries = texts.map((text, i) => {
    const data = encode(text);
    const dataHash = hash(data);
    const frame = frameDigest(hash, {
      stream,
      type,
      dataHash,
      metaHash: null,
      writeId,
      snapshot: false,
    });
    frames.push(frame);
    const seq = prev.next + i;
    lastHash = chain(hash, lastHash, seq, frame);
    return {
      stream,
      seq,
      type,
      data,
      meta: null,
      dataHash,
      hash: lastHash,
      format: prev.format,
      writeId,
      snapshot: false,
    };
  });
  const receipt: Receipt = {
    writeId,
    first: prev.next,
    last: prev.next + texts.length - 1,
    prevHash: prev.lastHash,
    lastHash,
    digest: batchDigest(hash, frames),
    format: prev.format,
  };
  return {
    ifHead: { epoch, next: prev.next, lastHash: prev.lastHash },
    write: {
      partition: partitionOf(stream, store.partitions),
      head: {
        next: prev.next + texts.length,
        lastHash,
        lowWater: prev.lowWater,
        anchor: prev.anchor,
        sealed: prev.sealed,
        bytes: prev.bytes + entries.reduce((n, e) => n + e.data.byteLength, 0),
        format: prev.format,
      },
      entries,
      receipt,
      ...(options.redact === undefined ? {} : { redact: options.redact }),
    },
  };
}
