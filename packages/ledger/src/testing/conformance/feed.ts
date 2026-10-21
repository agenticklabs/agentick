import { describe, expect, it } from "vitest";

import { genesis, sha256 } from "../../chain.js";
import { REDACT, SEAL, type Cursor } from "../../contract.js";
import {
  decode,
  drainFeed,
  entriesPage,
  event,
  eventually,
  foldChain,
  raced,
  sharedPartitionNames,
  writeId,
} from "../shared.js";
import type { Harness } from "./harness.js";

const hash = sha256();

export function feedSection(h: Harness): void {
  describe("feed", () => {
    it("delivers a partition's entries once each, every stream in seq order", async () => {
      const streams = ["run/a", "run/a+inbox"];
      for (let i = 0; i < 6; i++)
        await h.ok(streams[i % 2]!, {
          expect: "any",
          entries: [event(`${i}`)],
          writeId: writeId(),
        });
      await eventually(async () => {
        const { entries } = await drainFeed((cursor) =>
          h.ledger().readAll(h.partitionFor("run/a"), cursor, { limit: 2 }),
        );
        const seen = entries.filter((e) => streams.includes(e.stream));
        expect(seen).toHaveLength(6);
        for (const stream of streams)
          expect(seen.filter((e) => e.stream === stream).map((e) => e.seq)).toEqual([0, 1, 2]);
      });
    });

    it("places an append that started after another returned at a greater position", async () => {
      const [a, b] = sharedPartitionNames(h.partitionFor);
      await h.ok(a, { expect: "any", entries: [event("1")], writeId: writeId() });
      await h.ok(b, { expect: "any", entries: [event("2")], writeId: writeId() });
      await h.ok(a, { expect: "any", entries: [event("3")], writeId: writeId() });
      await eventually(async () => {
        const { entries } = await drainFeed((cursor) =>
          h.ledger().readAll(h.partitionFor(a), cursor, { limit: 100 }),
        );
        expect(entries.filter((e) => [a, b].includes(e.stream)).map((e) => decode(e.data))).toEqual(
          ["1", "2", "3"],
        );
      });
    });

    it("advances through a filtered page with no matches", async () => {
      await h.ok("run/a", { expect: "any", entries: [event("a")], writeId: writeId() });
      await h.feedOf("run/a");
      const page = await h.ledger().readAll(h.partitionFor("run/a"), null, { prefix: "nothing/" });
      expect(page).toMatchObject({ kind: "entries", entries: [], caughtUp: true });
      const after = await h
        .ledger()
        .readAll(h.partitionFor("run/a"), entriesPage(page).next, { prefix: "run/" });
      expect(after).toMatchObject({ kind: "entries", entries: [] });
    });

    it("filters by prefix: a category is the prefix with its slash", async () => {
      await h.ok("run/x", { expect: "any", entries: [event("a")], writeId: writeId() });
      await h.ok("run", { expect: "any", entries: [event("b")], writeId: writeId() });
      await h.ok("runner/y", { expect: "any", entries: [event("c")], writeId: writeId() });
      expect((await h.feedOf("run/x", "run/")).map((e) => e.stream)).toEqual(["run/x"]);
      expect(await h.feedOf("run", "run/")).toEqual([]);
      expect(await h.feedOf("runner/y", "run/")).toEqual([]);
      expect((await h.feedOf("runner/y", "run")).map((e) => e.stream)).toEqual(["runner/y"]);
    });

    it("never skips a matching entry on a filtered page, whatever the limit", async () => {
      const [a, b] = sharedPartitionNames(h.partitionFor);
      for (let i = 0; i < 20; i++)
        await h.ok(i % 2 === 0 ? a : b, {
          expect: "any",
          entries: [event(`${i}`)],
          writeId: writeId(),
        });
      expect((await h.feedOf(a, "a/", 1)).map((e) => e.seq)).toEqual(
        Array.from({ length: 10 }, (_, i) => i),
      );
    });

    it("hands out feed entries it no longer references", async () => {
      await h.ok("run/a", { expect: "any", entries: [event("original")], writeId: writeId() });
      const [first] = await h.feedOf("run/a");
      first!.data!.fill(0);
      first!.hash.fill(0);
      const [again] = await h.feedOf("run/a");
      expect(decode(again!.data)).toBe("original");
      expect(again!.hash).not.toEqual(first!.hash);
    });

    it("rejects a cursor of another partition, and one in a layout the store never issued", async () => {
      const next = await h.caughtUp(0);
      await expect(h.ledger().readAll(1, next)).rejects.toMatchObject({ code: "invalid-cursor" });
      await expect(h.ledger().readAll(0, " 0:0" as Cursor)).rejects.toMatchObject({
        code: "invalid-cursor",
      });
    });

    it("lists a partition's streams in code-point order, with the end marked", async () => {
      const [a, b] = sharedPartitionNames(h.partitionFor);
      await h.ok(b, { expect: "any", entries: [event("b")], writeId: writeId() });
      await h.ok(a, { expect: "any", entries: [event("a")], writeId: writeId() });
      const listing = await h.ledger().readStreams(h.partitionFor(a), null);
      expect(listing.names.filter((n) => n === a || n === b)).toEqual([a, b]);
      expect(listing.atEnd).toBe(true);
      const second = await h.ledger().readStreams(h.partitionFor(a), a, 1);
      expect(second.names[0]).toBe(b);
    });
  });

  describe("wait", () => {
    it("resolves at once with the partitions that are behind", async () => {
      const partition = h.partitionFor("run/a");
      await h.ok("run/a", { expect: "any", entries: [event("a")], writeId: writeId() });
      await eventually(async () =>
        expect(await h.ledger().wait(new Map([[partition, null]]))).toEqual([partition]),
      );
    });

    it("resolves when an append lands past a caught-up cursor, before any timeout", async () => {
      const partition = h.partitionFor("run/a");
      const next = await h.caughtUp(partition);
      const waiting = h.ledger().wait(new Map([[partition, next]]));
      expect(await raced(waiting, 50)).toBe("timeout");
      await h.ok("run/a", { expect: "any", entries: [event("b")], writeId: writeId() });
      expect(await raced(waiting)).toBe("woken");
      expect(await waiting).toEqual([partition]);
    });

    it("rejects with the signal's reason when aborted before it waits", async () => {
      const next = await h.caughtUp(0);
      const controller = new AbortController();
      const waiting = h.ledger().wait(new Map([[0, next]]), controller.signal);
      controller.abort(new Error("stop"));
      await expect(waiting).rejects.toThrow("stop");
    });

    it("rejects with the signal's reason when aborted while waiting", async () => {
      const next = await h.caughtUp(0);
      const controller = new AbortController();
      const waiting = h.ledger().wait(new Map([[0, next]]), controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort(new Error("stop"));
      await expect(waiting).rejects.toThrow("stop");
    });
  });

  describe("redact", () => {
    it("nulls the data, keeps the hash, and appends the audit entry the feed carries", async () => {
      const landed = await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("secret"), event("kept")],
        writeId: writeId(),
      });
      expect(await h.ledger().redact("s/a", 0)).toEqual({
        kind: "redacted",
        audit: 2,
        epoch: landed.epoch,
      });
      const entries = await h.entriesOf("s/a");
      expect(entries[0]!.data).toBeNull();
      expect(entries[0]!.dataHash).toEqual(hash(new TextEncoder().encode("secret")));
      expect(decode(entries[1]!.data)).toBe("kept");
      expect(entries[2]!.type).toBe(REDACT);
      expect(JSON.parse(decode(entries[2]!.data))).toMatchObject({ seq: 0 });
      const feed = await h.feedOf("s/a");
      expect(feed[0]!.data).toBeNull();
      expect(feed[2]!.type).toBe(REDACT);
    });

    it("still verifies the chain", async () => {
      await h.ok("s/a", { expect: { next: 0 }, entries: [event("secret")], writeId: writeId() });
      await h.ledger().redact("s/a", 0);
      const end = foldChain(hash, await h.entriesOf("s/a"), genesis());
      expect((await h.ledger().info("s/a"))?.lastHash).toEqual(end);
    });

    it("frees the nulled bytes and counts the audit's", async () => {
      const landed = await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("x".repeat(100)), event("kept")],
        writeId: writeId(),
      });
      expect(landed.bytes).toBe(104);
      const redacted = await h.ledger().redact("s/a", 0);
      const audit = (await h.entriesOf("s/a")).find((e) => e.type === REDACT)!;
      expect(redacted.kind).toBe("redacted");
      expect((await h.ledger().info("s/a"))?.bytes).toBe(4 + audit.data!.byteLength);
    });

    it("is idempotent for the life of the stream, and allowed on a sealed stream", async () => {
      await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("secret")],
        writeId: writeId(),
        seal: true,
      });
      expect((await h.ledger().redact("s/a", 0)).kind).toBe("redacted");
      expect((await h.ledger().redact("s/a", 0)).kind).toBe("already");
      const entries = await h.entriesOf("s/a");
      expect(entries.map((e) => e.type)).toEqual(["test.event", SEAL, REDACT]);
      expect(entries[0]!.data).toBeNull();
      expect((await h.ledger().info("s/a"))?.sealed).toBe(true);
    });

    it("refuses a position the stream does not have, and the ledger's own entries", async () => {
      await h.ok("s/a", {
        expect: { next: 0 },
        entries: [event("a")],
        writeId: writeId(),
        seal: true,
      });
      await expect(h.ledger().redact("s/a", 5)).rejects.toMatchObject({ code: "invalid-read" });
      await expect(h.ledger().redact("s/none", 0)).rejects.toMatchObject({ code: "invalid-read" });
      await expect(h.ledger().redact("s/a", 1)).rejects.toMatchObject({ code: "invalid-read" });
      await h.ledger().redact("s/a", 0);
      await expect(h.ledger().redact("s/a", 2)).rejects.toMatchObject({ code: "invalid-read" });
    });
  });
}
