import { afterEach, describe, expect, it } from "vitest";

import { sha256 } from "../../chain.js";
import type { AppendRequest, Cursor, Entry, Ledger } from "../../contract.js";
import { createLedger, DEFAULT_BUDGET } from "../../engine.js";
import { drainFeed, entriesPage, event, eventually, type MakeStore } from "../shared.js";

const hash = sha256();

/** The obligations that need the clock and the limits the suite hands the store. */
export function runClockedConformance(label: string, makeStore: MakeStore): void {
  describe(`${label}: retention and limits`, () => {
    let now = 1_000;
    const open: Ledger[] = [];
    afterEach(async () => {
      for (const ledger of open.splice(0)) await ledger[Symbol.asyncDispose]();
    });

    /** A ledger over a store on the suite's clock; the deadline shrinks under the suite's short retention only. */
    const clocked = async (retention: number) => {
      const store = await makeStore({ partitions: 1, now: () => now, retention });
      const honoured = store.guarantees.retention === retention;
      const deadlineMs = honoured
        ? Math.min(Math.floor(retention / 2), DEFAULT_BUDGET.deadlineMs)
        : DEFAULT_BUDGET.deadlineMs;
      const ledger = createLedger(store, { budget: { ...DEFAULT_BUDGET, deadlineMs } });
      open.push(ledger);
      return { ledger, honoured };
    };
    const limited = async () => {
      const limits = {
        streamEntries: 3,
        streamEntriesSoft: 2,
        streamBytes: 10,
        streamBytesSoft: 8,
      };
      const store = await makeStore({
        partitions: 1,
        now: Date.now,
        retention: Number.POSITIVE_INFINITY,
        limits,
      });
      const ledger = createLedger(store);
      open.push(ledger);
      return {
        ledger,
        honoured: store.limits.streamEntries === 3 && store.limits.streamBytes === 10,
      };
    };
    const original: AppendRequest = { expect: "any", entries: [event("a")], writeId: "w-1" };
    const fenced: AppendRequest = { expect: { next: 0 }, entries: [event("a")], writeId: "w-f" };
    const snapshot = (next: number): AppendRequest => ({
      expect: { next },
      entries: [event("snap", "test.snapshot")],
      writeId: `snap-${next}`,
      archivePrior: true,
    });

    describe("retention", () => {
      it("stamps storedAt from the store's clock", async ({ skip }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        await ledger.append("s/a", original);
        const page = await ledger.read("s/a", 0);
        expect(page.kind === "entries" && page.entries[0]!.storedAt).toBe(now);
      });

      it("reclaims an archived prefix after retention, and forgets its writeIds", async ({
        skip,
      }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        await ledger.append("s/a", original);
        await ledger.append("s/a", snapshot(1));
        expect(await ledger.append("s/a", original)).toMatchObject({
          kind: "ok",
          replayed: true,
          first: 0,
        });
        now += 99;
        expect(await ledger.append("s/a", original)).toMatchObject({
          kind: "ok",
          replayed: true,
          first: 0,
        });
        now += 1;
        expect(await ledger.append("s/a", original)).toMatchObject({
          kind: "ok",
          replayed: false,
          first: 2,
        });
      });

      it("degrades a fenced retry after reclaim to archived, never a second landing", async ({
        skip,
      }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        await ledger.append("s/a", fenced);
        await ledger.append("s/a", snapshot(1));
        now += 100;
        expect(await ledger.append("s/a", fenced)).toMatchObject({ kind: "archived", lowWater: 1 });
        expect((await ledger.info("s/a"))?.next).toBe(2);
      });

      it("reclaims the entries, not only the receipts", async ({ skip }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        await ledger.append("s/a", original);
        await ledger.append("s/a", snapshot(1));
        now += 100;
        expect(await ledger.read("s/a", 0)).toMatchObject({ kind: "archived", lowWater: 1 });
        const kept = await ledger.read("s/a", 1);
        expect(kept.kind === "entries" && kept.entries.map((e) => e.seq)).toEqual([1]);
      });

      it("reports a reclaimed position to redact as such, writing no audit", async ({ skip }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        await ledger.append("s/a", original);
        await ledger.append("s/a", snapshot(1));
        expect((await ledger.redact("s/a", 0)).kind).toBe("redacted");
        now += 100;
        expect(await ledger.redact("s/a", 0)).toMatchObject({ kind: "reclaimed", lowWater: 1 });
        expect((await ledger.info("s/a"))?.next).toBe(3);
      });

      it("keeps the snapshot and its writeId when the prefix before it is reclaimed", async ({
        skip,
      }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        await ledger.append("s/a", original);
        await ledger.append("s/a", snapshot(1));
        now += 100;
        expect(await ledger.append("s/a", snapshot(1))).toMatchObject({
          kind: "ok",
          replayed: true,
          first: 1,
        });
        const kept = await ledger.read("s/a", 1);
        expect(kept.kind === "entries" && kept.entries.map((e) => e.type)).toEqual([
          "test.snapshot",
        ]);
      });

      it("shows the reclaim backlog in health until a sweep runs, then none", async ({ skip }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        await ledger.append("s/a", original);
        await ledger.append("s/a", snapshot(1));
        expect((await ledger.health()).reclaimBacklog).toBe(0);
        now += 100;
        expect((await ledger.health()).reclaimBacklog).toBe(1);
        await ledger.info("s/a");
        const swept = await ledger.health();
        expect(swept.reclaimBacklog).toBe(0);
        expect(swept.sweptAt).toBe(now);
      });

      it("trims the feed after retention, says where to resume, and reports a cursor below the base as trimmed", async ({
        skip,
      }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        const empty = entriesPage(await ledger.readAll(0, null)).next;
        await ledger.append("s/a", original);
        const first = await eventually(async () => {
          const page = entriesPage(await ledger.readAll(0, null));
          expect(page.entries).toHaveLength(1);
          return page;
        });
        now += 100;
        await ledger.append("s/a", { expect: "any", entries: [event("b")], writeId: "w-2" });
        await eventually(async () => {
          const trimmed = entriesPage(await ledger.readAll(0, null));
          expect(trimmed.entries.map((e) => e.writeId)).toEqual(["w-2"]);
        });
        expect(await ledger.readAll(0, empty)).toMatchObject({ kind: "trimmed" });
        const resumed = await ledger.readAll(0, first.next);
        expect(resumed.kind === "entries" && resumed.entries.map((e) => e.writeId)).toEqual([
          "w-2",
        ]);
      });

      it("trims a partition whose whole feed has aged out, and reads nothing from it", async ({
        skip,
      }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        await ledger.append("s/a", original);
        const { next: atEnd } = await eventually(() => drainFeed((c) => ledger.readAll(0, c)));
        now += 100;
        await ledger.info("s/a");
        await eventually(async () => {
          expect(await ledger.readAll(0, null)).toMatchObject({
            kind: "entries",
            entries: [],
            caughtUp: true,
          });
        });
        expect(await ledger.readAll(0, atEnd)).toMatchObject({ kind: "entries", entries: [] });
        expect(
          await ledger.wait(new Map([[0, null]]), AbortSignal.timeout(50)).catch(() => []),
        ).toEqual([]);
      });

      it("keeps the whole feed within retention", async ({ skip }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        await ledger.append("s/a", original);
        now += 99;
        await ledger.append("s/a", { expect: "any", entries: [event("b")], writeId: "w-2" });
        const { entries } = await eventually(() => drainFeed((c) => ledger.readAll(0, c)));
        expect(entries.map((e) => e.writeId)).toEqual(["w-1", "w-2"]);
      });
    });

    describe("forwarding (DESIGN.md concern 9)", () => {
      /** Forward every entry of `source` after `cursor` to `target`, the writeId a digest of the source identity. */
      const forward = async (ledger: Ledger, cursor: Cursor | null, target: string) => {
        const page = await ledger.readAll(0, cursor, { prefix: "src/" });
        if (page.kind === "trimmed") return { page, landed: [] as string[] };
        const landed: string[] = [];
        for (const entry of page.entries) {
          const result = await ledger.append(target, {
            expect: "any",
            entries: [event(`fwd:${entry.seq}`, "test.forward")],
            writeId: forwardId(entry),
          });
          landed.push(
            result.kind === "ok" ? (result.replayed ? "replayed" : "landed") : result.kind,
          );
        }
        return { page, landed };
      };

      it("never forwards a source entry twice within one ledger, from any old cursor", async ({
        skip,
      }) => {
        const { ledger, honoured } = await clocked(100);
        if (!honoured) skip("the store declares its own retention");
        const start = entriesPage(await ledger.readAll(0, null)).next;
        await ledger.append("src/a", { expect: "any", entries: [event("1")], writeId: "s-1" });
        const first = await forward(ledger, start, "dst/a");
        expect(first.landed).toEqual(["landed"]);
        await ledger.append("dst/a", snapshot(1));
        now += 99;
        const again = await forward(ledger, start, "dst/a");
        expect(again.landed).toEqual(["replayed"]);
        now += 1;
        await ledger.info("dst/a");
        const late = await forward(ledger, start, "dst/a");
        expect(late.page.kind).toBe("trimmed");
        expect(late.landed).toEqual([]);
        expect((await ledger.info("dst/a"))?.next).toBe(2);
      });

      it("forwards twice across ledgers when the target's retention is shorter than the source's", async ({
        skip,
      }) => {
        const source = await clocked(200);
        const target = await clocked(100);
        if (!source.honoured || !target.honoured) skip("the store declares its own retention");
        await source.ledger.append("src/a", {
          expect: "any",
          entries: [event("1")],
          writeId: "s-1",
        });
        const page = entriesPage(await eventually(() => source.ledger.readAll(0, null)));
        const [entry] = page.entries;
        expect(await target.ledger.append("dst/a", forwarded(entry!))).toMatchObject({
          kind: "ok",
          replayed: false,
        });
        await target.ledger.append("dst/a", snapshot(1));
        now += 100;
        await target.ledger.info("dst/a");
        expect(entriesPage(await source.ledger.readAll(0, null)).entries.map((e) => e.seq)).toEqual(
          [0],
        );
        expect(await target.ledger.append("dst/a", forwarded(entry!))).toMatchObject({
          kind: "ok",
          replayed: false,
          first: 2,
        });
      });
    });

    describe("stream limits", () => {
      it("reports nearLimit past a soft limit and refuses past a hard one", async ({ skip }) => {
        const { ledger, honoured } = await limited();
        if (!honoured) skip("the store declares its own limits");
        expect(
          await ledger.append("s/a", { expect: "any", entries: [event("a")], writeId: "1" }),
        ).toMatchObject({ nearLimit: false });
        expect(
          await ledger.append("s/a", { expect: "any", entries: [event("b")], writeId: "2" }),
        ).toMatchObject({ nearLimit: true });
        expect(
          await ledger.append("s/a", { expect: "any", entries: [event("c")], writeId: "3" }),
        ).toMatchObject({ kind: "ok" });
        expect(
          await ledger.append("s/a", { expect: "any", entries: [event("d")], writeId: "4" }),
        ).toMatchObject({
          kind: "too-large",
          limit: "streamEntries",
        });
      });

      it("reports conflict and sealed before a stream limit", async ({ skip }) => {
        const { ledger, honoured } = await limited();
        if (!honoured) skip("the store declares its own limits");
        for (const id of ["1", "2", "3"])
          await ledger.append("s/a", { expect: "any", entries: [event(id)], writeId: id });
        expect(
          await ledger.append("s/a", { expect: { next: 0 }, entries: [event("x")], writeId: "4" }),
        ).toMatchObject({ kind: "conflict" });
        await ledger.append("s/b", {
          expect: "any",
          entries: [event("a")],
          writeId: "s",
          seal: true,
        });
        expect(
          await ledger.append("s/b", {
            expect: "any",
            entries: [event("x"), event("y"), event("z")],
            writeId: "5",
          }),
        ).toMatchObject({ kind: "sealed" });
      });

      it("counts retained bytes and entries, so archiving relieves both limits", async ({
        skip,
      }) => {
        const { ledger, honoured } = await limited();
        if (!honoured) skip("the store declares its own limits");
        await ledger.append("s/a", { expect: "any", entries: [event("123456789")], writeId: "1" });
        expect(
          await ledger.append("s/a", { expect: "any", entries: [event("12")], writeId: "2" }),
        ).toMatchObject({ limit: "streamBytes" });
        expect(
          await ledger.append("s/a", {
            expect: { next: 1 },
            entries: [event("12")],
            writeId: "3",
            archivePrior: true,
          }),
        ).toMatchObject({ kind: "ok", bytes: 2 });
        expect(
          await ledger.append("s/a", { expect: "any", entries: [event("x")], writeId: "4" }),
        ).toMatchObject({ kind: "ok" });
        for (const id of ["5", "6"])
          await ledger.append("s/b", { expect: "any", entries: [event(id)], writeId: id });
        await ledger.append("s/b", {
          expect: { next: 2 },
          entries: [event("s", "test.snapshot")],
          writeId: "7",
          archivePrior: true,
        });
        expect(
          await ledger.append("s/b", { expect: "any", entries: [event("8")], writeId: "8" }),
        ).toMatchObject({ kind: "ok" });
        expect(
          await ledger.append("s/b", { expect: "any", entries: [event("9")], writeId: "9" }),
        ).toMatchObject({ kind: "ok" });
        expect(
          await ledger.append("s/b", { expect: "any", entries: [event("10")], writeId: "10" }),
        ).toMatchObject({
          kind: "too-large",
          limit: "streamEntries",
        });
      });

      it("lets a stream reach exactly its limit", async ({ skip }) => {
        const { ledger, honoured } = await limited();
        if (!honoured) skip("the store declares its own limits");
        expect(
          await ledger.append("s/a", {
            expect: "any",
            entries: [event("1234567890")],
            writeId: "1",
          }),
        ).toMatchObject({ kind: "ok", bytes: 10 });
      });

      it("always fits a terminal append, and nothing wider", async ({ skip }) => {
        const { ledger, honoured } = await limited();
        if (!honoured) skip("the store declares its own limits");
        for (const id of ["1", "2", "3"])
          await ledger.append("s/a", { expect: "any", entries: [event(id)], writeId: id });
        expect(
          await ledger.append("s/a", {
            expect: "any",
            entries: [event("s/b", "test.continued"), event("x")],
            writeId: "wide",
            seal: true,
          }),
        ).toMatchObject({ kind: "too-large" });
        expect(
          await ledger.append("s/a", {
            expect: "any",
            entries: [event("s/b", "test.continued")],
            writeId: "end",
            seal: true,
          }),
        ).toMatchObject({ kind: "ok", last: 4 });
      });

      it("always fits a redaction, once per position, on a stream at its cap", async ({ skip }) => {
        const { ledger, honoured } = await limited();
        if (!honoured) skip("the store declares its own limits");
        for (const id of ["1", "2", "3"])
          await ledger.append("s/a", { expect: "any", entries: [event(id)], writeId: id });
        expect((await ledger.redact("s/a", 0)).kind).toBe("redacted");
        expect((await ledger.redact("s/a", 0)).kind).toBe("already");
        expect((await ledger.info("s/a"))?.next).toBe(4);
      });
    });
  });
}

/** A forward's writeId: a digest of the source entry's identity, never the concatenation. */
const forwardId = (entry: Entry): string =>
  Array.from(
    hash(
      new TextEncoder().encode(`${entry.stream}#${entry.seq}:${Array.from(entry.hash).join(",")}`),
    ),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");

const forwarded = (entry: Entry): AppendRequest => ({
  expect: "any",
  entries: [event(`fwd:${entry.seq}`, "test.forward")],
  writeId: forwardId(entry),
});
