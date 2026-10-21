import { describe, expect, it } from "vitest";

import {
  LedgerMisuse,
  LedgerUnavailable,
  SEAL,
  type AppendRequest,
  type Cursor,
  type Ledger,
} from "../../contract.js";
import { decode, encode, event, writeId } from "../shared.js";
import type { Harness } from "./harness.js";

export function lifecycleSection(h: Harness): void {
  describe("lifecycle", () => {
    it("lets appends in flight finish, then refuses calls", async () => {
      const ledger = h.ledger();
      const pending = ledger.append("s/a", {
        expect: "any",
        entries: [event("a")],
        writeId: writeId(),
      });
      const disposing = ledger[Symbol.asyncDispose]();
      expect((await pending).kind).toBe("ok");
      await disposing;
      await expect(
        ledger.append("s/a", { expect: "any", entries: [event("b")], writeId: writeId() }),
      ).rejects.toBeInstanceOf(LedgerUnavailable);
      await expect(ledger.info("s/a")).rejects.toBeInstanceOf(LedgerUnavailable);
    });

    it("ends a pending wait", async () => {
      const next = await h.caughtUp(0);
      const waiting = h.ledger().wait(new Map([[0, next]]));
      await h.ledger()[Symbol.asyncDispose]();
      await expect(waiting).rejects.toBeInstanceOf(LedgerUnavailable);
    });

    it("ends a pending wait that has its own signal", async () => {
      const next = await h.caughtUp(0);
      const waiting = h.ledger().wait(new Map([[0, next]]), new AbortController().signal);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await h.ledger()[Symbol.asyncDispose]();
      await expect(waiting).rejects.toBeInstanceOf(LedgerUnavailable);
    });

    it("disposes once, however often it is asked", async () => {
      const first = h.ledger()[Symbol.asyncDispose]();
      expect(h.ledger()[Symbol.asyncDispose]()).toBe(first);
      await first;
    });

    it("closes with await using", async () => {
      let scoped: Ledger | undefined;
      {
        await using inScope = await h.make();
        scoped = inScope;
        await inScope.append("s/a", { expect: "any", entries: [event("a")], writeId: writeId() });
      }
      await expect(scoped.info("s/a")).rejects.toBeInstanceOf(LedgerUnavailable);
    });

    it("reports its health", async () => {
      const health = await h.ledger().health();
      expect(health.inFlightBytes).toBe(0);
      expect(health.lanes).toBe(0);
      expect(health.epoch.size).toBe(h.ledger().partitions);
    });
  });

  describe("misuse", () => {
    const append = (overrides: Record<string, unknown>) => () =>
      h.ledger().append("s/a", {
        expect: "any",
        entries: [event("a")],
        writeId: writeId(),
        ...overrides,
      } as AppendRequest);
    const detached = () => {
      const buffer = new ArrayBuffer(4);
      const view = new Uint8Array(buffer);
      (buffer as unknown as { transfer(): ArrayBuffer }).transfer();
      return view;
    };

    it.each([
      [
        "an invalid stream name",
        () => h.ledger().append("$s", { expect: "any", entries: [event("a")], writeId: writeId() }),
      ],
      ["a stream name of 513 bytes", () => h.ledger().info("x".repeat(513))],
      ["a stream name that is not a string", () => h.ledger().info(123 as unknown as string)],
      ["a reserved entry type", append({ entries: [event("a", "$x")] })],
      ["an entry type with a space", append({ entries: [event("a", "a b")] })],
      ["an entry type of 256 bytes", append({ entries: [event("a", "t".repeat(256))] })],
      ["an empty writeId", append({ writeId: "" })],
      ["a reserved writeId", append({ writeId: "$redact/0" })],
      ["a writeId of 256 bytes", append({ writeId: "w".repeat(256) })],
      ["a writeId with NUL", append({ writeId: "a\0b" })],
      ["a writeId with a lone surrogate", append({ writeId: "\uD800" })],
      ["an empty append", append({ entries: [] })],
      [
        "a seal-only append that archives",
        append({ entries: [], seal: true, archivePrior: true, expect: { next: 0 } }),
      ],
      ["a seal that is not a boolean", append({ seal: "yes" })],
      ["expect null", append({ expect: null })],
      ["a negative expect.next", append({ expect: { next: -1 } })],
      ["a fractional expect.next", append({ expect: { next: 1.5 } })],
      ["data that is a string", append({ entries: [{ type: "t", data: "abc" }] })],
      ["data wider than a byte", append({ entries: [{ type: "t", data: new Float64Array(4) }] })],
      [
        "data that is a DataView",
        append({ entries: [{ type: "t", data: new DataView(new ArrayBuffer(4)) }] }),
      ],
      ["data over a detached buffer", append({ entries: [{ type: "t", data: detached() }] })],
      ["meta that is a string", append({ entries: [{ type: "t", data: encode("a"), meta: "m" }] })],
      ["a lastHash that is a string", append({ expect: { next: 0, lastHash: "x".repeat(32) } })],
      ["a lastHash of 31 bytes", append({ expect: { next: 0, lastHash: new Uint8Array(31) } })],
      ["a lastHash of 33 bytes", append({ expect: { next: 0, lastHash: new Uint8Array(33) } })],
      ["a read from a negative position", () => h.ledger().read("s/a", -1)],
      ["a read from a fractional position", () => h.ledger().read("s/a", 0.5)],
      ["a read of limit 0", () => h.ledger().read("s/a", 0, 0)],
      ["a feed read of limit 0", () => h.ledger().readAll(0, null, { limit: 0 })],
      [
        "a prefix that is not a string",
        () => h.ledger().readAll(0, null, { prefix: 1 as unknown as string }),
      ],
      ["a cursor that is not a string", () => h.ledger().readAll(0, 42 as unknown as Cursor)],
      ["a partition out of range", () => h.ledger().readAll(h.ledger().partitions, null)],
      ["a fractional partition", () => h.ledger().readAll(0.5, null)],
      ["a wait on no partitions", () => h.ledger().wait(new Map())],
      [
        "a wait on a partition out of range",
        () => h.ledger().wait(new Map([[h.ledger().partitions, null]])),
      ],
      ["a listing after an invalid name", () => h.ledger().readStreams(0, "$x")],
      ["a redaction at a negative position", () => h.ledger().redact("s/a", -1)],
    ])("rejects %s as misuse, before the store is asked", async (_, call) => {
      await expect(call()).rejects.toBeInstanceOf(LedgerMisuse);
    });

    it("accepts names, types and writeIds exactly at their limits", async () => {
      const result = await h.ledger().append("x".repeat(512), {
        expect: "any",
        entries: [{ type: "t".repeat(255), data: encode("a") }],
        writeId: "w".repeat(255),
      });
      expect(result.kind).toBe("ok");
    });

    it("accepts any one-byte typed array as bytes", async () => {
      const result = await h.ok("s/a", {
        expect: "any",
        entries: [
          { type: "test.event", data: Int8Array.from([104, 105]) as unknown as Uint8Array },
        ],
        writeId: writeId(),
      });
      expect(result.kind).toBe("ok");
      expect(decode((await h.entriesOf("s/a"))[0]!.data)).toBe("hi");
    });

    it("reads a view through its real offset", async () => {
      const data = Object.defineProperty(encode("xxoriginal").subarray(2), "byteOffset", {
        value: 0,
      });
      await h.ok("s/a", {
        expect: "any",
        entries: [{ type: "test.event", data }],
        writeId: writeId(),
      });
      expect(decode((await h.entriesOf("s/a"))[0]!.data)).toBe("original");
    });

    it("reads each property of a request once", async () => {
      let reads = 0;
      const entry = {
        data: encode("a"),
        get type() {
          reads++;
          return reads === 1 ? "test.event" : SEAL;
        },
      };
      await h.ok("s/a", { expect: "any", entries: [entry], writeId: writeId() });
      expect(reads).toBe(1);
      expect((await h.entriesOf("s/a")).map((e) => e.type)).toEqual(["test.event"]);
      expect((await h.ledger().info("s/a"))?.sealed).toBe(false);
    });

    it("ignores an entries array's own methods and iterator", async () => {
      const entries = Object.assign([event("a"), event("b")], {
        map: () => [],
        [Symbol.iterator]: function* () {
          yield event("forged");
        },
      });
      await h.ok("s/a", { expect: { next: 0 }, entries, writeId: writeId(), archivePrior: true });
      expect((await h.entriesOf("s/a")).map((e) => decode(e.data))).toEqual(["a", "b"]);
    });
  });
}
