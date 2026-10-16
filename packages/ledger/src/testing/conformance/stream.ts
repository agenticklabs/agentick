import { describe, expect, it } from "vitest";

import { chain, frameDigest, genesis, sha256 } from "../../chain.js";
import { SEAL } from "../../contract.js";
import { decode, encode, event, writeId } from "../shared.js";
import type { Harness } from "./harness.js";

const hash = sha256();

export function streamSection(h: Harness): void {
  describe("seal", () => {
    it("ends the batch with a seal entry and refuses later appends", async () => {
      const result = await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("a")],
        writeId: writeId(),
        seal: true,
      });
      expect(result).toMatchObject({ first: 0, last: 1 });
      expect((await h.entriesOf("s/a")).at(-1)?.type).toBe(SEAL);
      expect((await h.ledger().info("s/a"))?.sealed).toBe(true);
      expect(
        await h
          .ledger()
          .append("s/a", { expect: "any", entries: [event("b")], writeId: writeId() }),
      ).toEqual({ kind: "sealed", next: 2, lastHash: result.lastHash, epoch: result.epoch });
    });
  });

  describe("archive", () => {
    it("archives everything before the snapshot, without reusing positions", async () => {
      await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("a"), event("b"), event("c")],
        writeId: writeId(),
      });
      const before = await h.entriesOf("s/a");
      const snap = await h.ok("s/a", {
        expect: { next: 3 },
        entries: [event("snap", "test.snapshot")],
        writeId: writeId(),
        archivePrior: true,
      });
      expect(snap.bytes).toBe(encode("snap").length);
      expect(await h.ledger().info("s/a")).toMatchObject({
        next: 4,
        lowWater: 3,
        anchor: before[2]!.hash,
        bytes: encode("snap").length,
      });
      expect(await h.ledger().read("s/a", 0)).toEqual({
        kind: "archived",
        lowWater: 3,
        anchor: before[2]!.hash,
      });
      const kept = await h.ledger().read("s/a", 3);
      expect(kept.kind === "entries" && kept.entries.map((e) => [e.type, e.snapshot])).toEqual([
        ["test.snapshot", true],
      ]);
    });

    it("marks only the first entry of an archiving batch as the snapshot", async () => {
      await h.ok("s/a", { expect: { next: 0 }, entries: [event("a")], writeId: writeId() });
      await h.ok("s/a", {
        expect: { next: 1 },
        entries: [event("snap", "test.snapshot"), event("more")],
        writeId: writeId(),
        archivePrior: true,
      });
      const kept = await h.ledger().read("s/a", 1);
      expect(kept.kind === "entries" && kept.entries.map((e) => e.snapshot)).toEqual([true, false]);
    });

    it("refuses archivePrior without a fence", async () => {
      await expect(
        h.ledger().append("s/a", {
          expect: "any",
          entries: [event("snap")],
          writeId: writeId(),
          archivePrior: true,
        }),
      ).rejects.toMatchObject({ code: "invalid-append" });
    });

    it("keeps archived entries in the feed", async () => {
      await h.ok("run/a", { expect: { next: 0 }, entries: [event("a")], writeId: writeId() });
      await h.ok("run/a", {
        expect: { next: 1 },
        entries: [event("snap", "test.snapshot")],
        writeId: writeId(),
        archivePrior: true,
      });
      expect((await h.feedOf("run/a")).map((e) => e.seq)).toEqual([0, 1]);
    });
  });

  describe("integrity", () => {
    it("chains every entry, from genesis, binding its writeId and snapshot flag", async () => {
      await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("a"), event("b")],
        writeId: writeId(),
      });
      await h.ok("s/a", {
        expect: { next: 2 },
        entries: [{ type: "test.meta", data: encode("c"), meta: encode('{"by":"u"}') }],
        writeId: writeId(),
        archivePrior: true,
        seal: true,
      });
      let prev = genesis();
      for (const entry of await h.feedOf("s/a")) {
        expect(entry.dataHash).toEqual(hash(entry.data!));
        expect(entry.format).toBe(h.ledger().guarantees.formats.writes);
        const metaHash = entry.meta ? hash(entry.meta) : null;
        prev = chain(hash, prev, entry.seq, frameDigest(hash, { ...entry, metaHash }));
        expect(entry.hash).toEqual(prev);
      }
      expect((await h.ledger().info("s/a"))?.lastHash).toEqual(prev);
    });

    it("keeps empty meta distinct from no meta", async () => {
      await h.ok("s/a", {
        expect: "any",
        entries: [
          { type: "test.event", data: encode("a"), meta: new Uint8Array() },
          { type: "test.event", data: encode("b") },
        ],
        writeId: writeId(),
      });
      const [withEmpty, without] = await h.entriesOf("s/a");
      expect(withEmpty!.meta).toEqual(new Uint8Array());
      expect(without!.meta).toBeNull();
    });
  });

  describe("limits", () => {
    it("refuses an oversized entry before anything is written", async () => {
      const ledger = h.ledger();
      const result = await ledger.append("s/a", {
        expect: "any",
        entries: [{ type: "test.big", data: new Uint8Array(ledger.limits.entryBytes + 1) }],
        writeId: writeId(),
      });
      expect(result).toEqual({
        kind: "too-large",
        limit: "entryBytes",
        max: ledger.limits.entryBytes,
      });
      expect(await ledger.info("s/a")).toBeNull();
    });

    it("counts meta against entryBytes", async () => {
      const ledger = h.ledger();
      expect(
        await ledger.append("s/a", {
          expect: "any",
          entries: [
            { type: "test.big", data: new Uint8Array(ledger.limits.entryBytes), meta: encode("m") },
          ],
          writeId: writeId(),
        }),
      ).toMatchObject({ kind: "too-large", limit: "entryBytes" });
    });

    it("accepts an entry exactly at the limit", async () => {
      const ledger = h.ledger();
      expect(
        (
          await ledger.append("s/a", {
            expect: "any",
            entries: [{ type: "test.big", data: new Uint8Array(ledger.limits.entryBytes) }],
            writeId: writeId(),
          })
        ).kind,
      ).toBe("ok");
    });

    it("refuses a batch over the entry count, counting the seal", async () => {
      const ledger = h.ledger();
      const entries = Array.from({ length: ledger.limits.batchEntries }, () => event("x"));
      expect(
        await ledger.append("s/a", { expect: "any", entries, writeId: writeId(), seal: true }),
      ).toMatchObject({
        kind: "too-large",
        limit: "batchEntries",
      });
      expect(await ledger.info("s/a")).toBeNull();
    });

    it("refuses a batch over its bytes, and accepts one exactly at them", async () => {
      const ledger = h.ledger();
      const { entryBytes, batchBytes, batchEntries } = ledger.limits;
      const count = Math.floor(batchBytes / entryBytes) + 1;
      if (count > batchEntries) return;
      const full = Array.from({ length: count - 1 }, () => ({
        type: "test.big",
        data: new Uint8Array(entryBytes),
      }));
      const rest = batchBytes - (count - 1) * entryBytes;
      expect(
        (
          await ledger.append("s/a", {
            expect: "any",
            entries: [...full, { type: "test.big", data: new Uint8Array(rest) }],
            writeId: writeId(),
          })
        ).kind,
      ).toBe("ok");
      expect(
        await ledger.append("s/b", {
          expect: "any",
          entries: [...full, { type: "test.big", data: new Uint8Array(rest + 1) }],
          writeId: writeId(),
        }),
      ).toMatchObject({ kind: "too-large", limit: "batchBytes" });
    });

    it("measures bytes through the view's real length", async () => {
      const ledger = h.ledger();
      const data = Object.defineProperty(
        new Uint8Array(ledger.limits.entryBytes + 1),
        "byteLength",
        { value: 1 },
      );
      expect(
        await ledger.append("s/a", {
          expect: "any",
          entries: [{ type: "test.big", data }],
          writeId: writeId(),
        }),
      ).toMatchObject({ kind: "too-large", limit: "entryBytes" });
    });
  });

  describe("read", () => {
    it("pages through a stream", async () => {
      await h.ok("s/a", {
        expect: "any",
        entries: [event("a"), event("b"), event("c")],
        writeId: writeId(),
      });
      expect(await h.ledger().read("s/a", 0, 2)).toMatchObject({
        kind: "entries",
        next: 2,
        atHead: false,
      });
      expect(await h.ledger().read("s/a", 2, 2)).toMatchObject({
        kind: "entries",
        next: 3,
        atHead: true,
      });
    });

    it("is at the head when a page ends exactly at the end", async () => {
      await h.ok("s/a", { expect: "any", entries: [event("a"), event("b")], writeId: writeId() });
      expect(await h.ledger().read("s/a", 0, 2)).toMatchObject({ next: 2, atHead: true });
    });

    it("never hands back a cursor past the end", async () => {
      await h.ok("s/a", { expect: "any", entries: [event("a")], writeId: writeId() });
      expect(await h.ledger().read("s/a", 100)).toEqual({
        kind: "entries",
        entries: [],
        next: 1,
        atHead: true,
      });
    });

    it("reads nothing, and no info, from a stream never written", async () => {
      expect(await h.ledger().read("s/none", 0)).toEqual({
        kind: "entries",
        entries: [],
        next: 0,
        atHead: true,
      });
      expect(await h.ledger().info("s/none")).toBeNull();
    });

    it.each([
      ["Uint8Array", (text: string) => encode(text)],
      ["Buffer", (text: string) => Buffer.from(text)],
      ["subarray", (text: string) => encode(`xx${text}`).subarray(2)],
    ])("copies %s input, and nothing handed out aliases the store", async (_, bytes) => {
      const data = bytes("original");
      const result = await h.ok("s/a", {
        expect: "any",
        entries: [{ type: "test.event", data }],
        writeId: writeId(),
      });
      data.fill(0x41);
      result.lastHash.fill(0);
      (await h.ledger().info("s/a"))!.lastHash.fill(0);
      const [entry] = await h.entriesOf("s/a");
      expect(decode(entry!.data)).toBe("original");
      entry!.data!.fill(0);
      entry!.hash.fill(0);
      const [again] = await h.entriesOf("s/a");
      expect(decode(again!.data)).toBe("original");
      expect(again!.dataHash).toEqual(hash(encode("original")));
      expect((await h.ledger().info("s/a"))!.lastHash).toEqual(again!.hash);
    });
  });
}
