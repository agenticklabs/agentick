import { describe, expect, it } from "vitest";

import { sha256 } from "../../chain.js";
import type { AppendRequest } from "../../contract.js";
import { decode, encode, event, writeId } from "../shared.js";
import type { Harness } from "./harness.js";

const hash = sha256();

export function appendSection(h: Harness): void {
  describe("append", () => {
    it("creates a stream at { next: 0 }", async () => {
      const result = await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("one")],
        writeId: writeId(),
      });
      expect(result).toMatchObject({ first: 0, last: 0, next: 1, replayed: false });
      const info = await h.ledger().info("s/a");
      expect(info).toMatchObject({ next: 1, lowWater: 0, sealed: false, epoch: result.epoch });
      expect(Number.isSafeInteger(info!.epoch)).toBe(true);
      expect(info!.format).toBe(h.ledger().guarantees.formats.writes);
    });

    it("lands a batch contiguously, under one writeId", async () => {
      const id = writeId();
      expect(
        await h.ok("s/a", {
          expect: { next: 0 },
          entries: [event("a"), event("b"), event("c")],
          writeId: id,
        }),
      ).toMatchObject({ first: 0, last: 2 });
      expect((await h.entriesOf("s/a")).map((e) => [e.seq, e.writeId, e.snapshot])).toEqual([
        [0, id, false],
        [1, id, false],
        [2, id, false],
      ]);
    });

    it("conflicts when next is stale, and says what is there", async () => {
      const first = await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("a")],
        writeId: writeId(),
      });
      expect(
        await h
          .ledger()
          .append("s/a", { expect: { next: 0 }, entries: [event("b")], writeId: writeId() }),
      ).toEqual({ kind: "conflict", next: 1, lastHash: first.lastHash, epoch: first.epoch });
    });

    it("conflicts when the fence is ahead of the head", async () => {
      await h.ok("s/a", { expect: { next: 0 }, entries: [event("a")], writeId: writeId() });
      expect(
        await h
          .ledger()
          .append("s/a", { expect: { next: 5 }, entries: [event("b")], writeId: writeId() }),
      ).toMatchObject({ kind: "conflict", next: 1 });
    });

    it("conflicts when lastHash differs, even at the right length", async () => {
      await h.ok("s/a", { expect: { next: 0 }, entries: [event("a")], writeId: writeId() });
      const result = await h.ledger().append("s/a", {
        expect: { next: 1, lastHash: new Uint8Array(32).fill(7) },
        entries: [event("b")],
        writeId: writeId(),
      });
      expect(result.kind).toBe("conflict");
    });

    it("lands at the right length and lastHash", async () => {
      const first = await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("a")],
        writeId: writeId(),
      });
      expect(
        await h.ledger().append("s/a", {
          expect: { next: 1, lastHash: first.lastHash },
          entries: [event("b")],
          writeId: writeId(),
        }),
      ).toMatchObject({ kind: "ok", first: 1 });
    });

    it('appends "any" at the end', async () => {
      await h.ok("s/a", { expect: "any", entries: [event("a")], writeId: writeId() });
      expect(
        (await h.ok("s/a", { expect: "any", entries: [event("b")], writeId: writeId() })).first,
      ).toBe(1);
    });

    it("treats identical bytes from another writer as a conflict, not a replay", async () => {
      const request = { expect: { next: 0 }, entries: [event("same")] } as const;
      await h.ok("s/a", { ...request, writeId: writeId() });
      expect((await h.ledger().append("s/a", { ...request, writeId: writeId() })).kind).toBe(
        "conflict",
      );
    });

    it("lands appends from one caller in call order", async () => {
      const ledger = h.ledger();
      const big = ledger.append("s/a", {
        expect: { next: 0 },
        entries: [{ type: "test.big", data: new Uint8Array(ledger.limits.entryBytes) }],
        writeId: writeId(),
      });
      const small = ledger.append("s/a", {
        expect: { next: 1 },
        entries: [event("b")],
        writeId: writeId(),
      });
      expect((await big).kind).toBe("ok");
      expect((await small).kind).toBe("ok");
    });

    it("copies data and meta at the call, before anything awaits", async () => {
      const data = encode("original");
      const meta = encode("by:u-1");
      const pending = h.ledger().append("s/a", {
        expect: "any",
        entries: [{ type: "test.event", data, meta }],
        writeId: writeId(),
      });
      data.fill(0x41);
      meta.fill(0x41);
      await pending;
      const [entry] = await h.entriesOf("s/a");
      expect(decode(entry!.data)).toBe("original");
      expect(decode(entry!.meta)).toBe("by:u-1");
      expect(entry!.dataHash).toEqual(hash(encode("original")));
    });

    it("withdraws an append aborted while it is queued, and sends nothing for it", async () => {
      const ledger = h.ledger();
      const controller = new AbortController();
      const first = ledger.append("s/a", {
        expect: "any",
        entries: [event("a")],
        writeId: writeId(),
      });
      const second = ledger.append(
        "s/a",
        { expect: "any", entries: [event("b")], writeId: "b" },
        { signal: controller.signal },
      );
      controller.abort(new Error("shutting down"));
      expect((await first).kind).toBe("ok");
      await expect(second).rejects.toThrow("shutting down");
      expect((await h.ledger().info("s/a"))?.next).toBe(1);
    });
  });

  describe("decision order", () => {
    it("replays a retried seal rather than reporting sealed", async () => {
      const request: AppendRequest = {
        expect: { next: 0 },
        entries: [],
        writeId: writeId(),
        seal: true,
      };
      await h.ok("s/a", request);
      expect(await h.ok("s/a", request)).toMatchObject({ replayed: true, first: 0, last: 0 });
    });

    it("replays a fenced retry whose append was archived since", async () => {
      const request: AppendRequest = {
        expect: { next: 0 },
        entries: [event("a")],
        writeId: writeId(),
      };
      const first = await h.ok("s/a", request);
      await h.ok("s/a", {
        expect: { next: 1 },
        entries: [event("snap", "test.snapshot")],
        writeId: writeId(),
        archivePrior: true,
      });
      expect(await h.ok("s/a", request)).toMatchObject({
        first: 0,
        replayed: true,
        lastHash: first.lastHash,
      });
    });

    it("reports sealed before a stale fence", async () => {
      await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("a")],
        writeId: writeId(),
        seal: true,
      });
      expect(
        (
          await h
            .ledger()
            .append("s/a", { expect: { next: 0 }, entries: [event("b")], writeId: writeId() })
        ).kind,
      ).toBe("sealed");
    });

    it("reports sealed before archived, for a retired stream", async () => {
      await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("a"), event("b")],
        writeId: writeId(),
      });
      await h.ok("s/a", {
        expect: { next: 2 },
        entries: [event("final", "test.snapshot")],
        writeId: writeId(),
        seal: true,
        archivePrior: true,
      });
      expect(
        await h
          .ledger()
          .append("s/a", { expect: { next: 0 }, entries: [event("x")], writeId: writeId() }),
      ).toMatchObject({ kind: "sealed", next: 4 });
    });

    it("reports archived, with the anchor, before a conflict", async () => {
      await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("a"), event("b")],
        writeId: writeId(),
      });
      const before = await h.entriesOf("s/a");
      await h.ok("s/a", {
        expect: { next: 2 },
        entries: [event("snap", "test.snapshot")],
        writeId: writeId(),
        archivePrior: true,
      });
      expect(
        await h
          .ledger()
          .append("s/a", { expect: { next: 1 }, entries: [event("x")], writeId: writeId() }),
      ).toEqual({ kind: "archived", lowWater: 2, anchor: before[1]!.hash });
    });
  });

  describe("retries", () => {
    it("replays a fenced retry at its original positions", async () => {
      const request: AppendRequest = {
        expect: { next: 0 },
        entries: [event("a"), event("b")],
        writeId: writeId(),
      };
      const first = await h.ok("s/a", request);
      expect(await h.ok("s/a", request)).toMatchObject({
        first: 0,
        last: 1,
        replayed: true,
        lastHash: first.lastHash,
      });
      expect((await h.ledger().info("s/a"))?.next).toBe(2);
    });

    it("replays a fenced retry after the stream has grown, fencing at the batch's end", async () => {
      const request: AppendRequest = {
        expect: { next: 0 },
        entries: [event("a")],
        writeId: writeId(),
      };
      const first = await h.ok("s/a", request);
      await h.ok("s/a", { expect: "any", entries: [event("b")], writeId: writeId() });
      expect(await h.ok("s/a", request)).toMatchObject({
        first: 0,
        last: 0,
        next: 1,
        replayed: true,
        lastHash: first.lastHash,
      });
    });

    it('replays an "any" retry, reporting the stream as it is now', async () => {
      const request: AppendRequest = { expect: "any", entries: [event("a")], writeId: writeId() };
      await h.ok("s/a", request);
      const second = await h.ok("s/a", {
        expect: "any",
        entries: [event("bb")],
        writeId: writeId(),
      });
      const replayed = await h.ok("s/a", request);
      expect(replayed).toMatchObject({ first: 0, replayed: true, bytes: second.bytes });
      expect((await h.ledger().info("s/a"))?.next).toBe(2);
    });

    it.each([
      [
        "other content",
        (id: string): AppendRequest => ({
          expect: { next: 0 },
          entries: [event("different")],
          writeId: id,
        }),
      ],
      [
        'other content, "any"',
        (id: string): AppendRequest => ({
          expect: "any",
          entries: [event("different")],
          writeId: id,
        }),
      ],
      [
        "another position",
        (id: string): AppendRequest => ({
          expect: { next: 1 },
          entries: [event("a")],
          writeId: id,
        }),
      ],
      [
        "another prefix",
        (id: string): AppendRequest => ({
          expect: { next: 0, lastHash: new Uint8Array(32).fill(1) },
          entries: [event("a")],
          writeId: id,
        }),
      ],
      [
        "a seal added",
        (id: string): AppendRequest => ({
          expect: { next: 0 },
          entries: [event("a")],
          writeId: id,
          seal: true,
        }),
      ],
    ])("refuses a writeId reused for %s", async (_, reuse) => {
      const id = writeId();
      await h.ok("s/a", { expect: { next: 0 }, entries: [event("a")], writeId: id });
      await expect(h.ledger().append("s/a", reuse(id))).rejects.toMatchObject({
        code: "write-id-reused",
        stream: "s/a",
        writeId: id,
      });
    });
  });

  describe("concurrency", () => {
    it("lets exactly one fenced append win a position", async () => {
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          h
            .ledger()
            .append("s/a", { expect: { next: 0 }, entries: [event(`w${i}`)], writeId: writeId() }),
        ),
      );
      expect(results.filter((r) => r.kind === "ok")).toHaveLength(1);
      expect(results.filter((r) => r.kind === "conflict")).toHaveLength(19);
      expect((await h.ledger().info("s/a"))?.next).toBe(1);
    });

    it('keeps racing "any" batches contiguous and gapless', async () => {
      const ids = Array.from({ length: 20 }, writeId);
      await Promise.all(
        ids.map((id) =>
          h.ok("s/a", {
            expect: "any",
            entries: [event("x"), event("y"), event("z")],
            writeId: id,
          }),
        ),
      );
      const entries = await h.entriesOf("s/a");
      expect(entries.map((e) => e.seq)).toEqual(Array.from({ length: 60 }, (_, i) => i));
      for (const id of ids) {
        const seqs = entries.filter((e) => e.writeId === id).map((e) => e.seq);
        expect(seqs).toEqual([seqs[0], seqs[0]! + 1, seqs[0]! + 2]);
      }
    });

    it.each([
      ["fenced", { next: 0 } as const],
      ['"any"', "any" as const],
    ])("appends once however many copies of a %s request race", async (_, fence) => {
      const request: AppendRequest = { expect: fence, entries: [event("a")], writeId: writeId() };
      const results = await Promise.all(Array.from({ length: 10 }, () => h.ok("s/a", request)));
      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      expect(new Set(results.map((r) => r.first)).size).toBe(1);
      expect((await h.ledger().info("s/a"))?.next).toBe(1);
    });
  });
}
