import { describe, expect, it } from "vitest";

import { LedgerMisuse } from "../contract.js";
import { partitionOf } from "../partition.js";
import { assertStreamName } from "../validate.js";

describe("partitionOf", () => {
  // FNV-1a 32 finalised with fmix32, from an independent implementation: with 2^32
  // partitions the partition is the hash itself. A change here moves every stream.
  it("is fmix32(FNV-1a) over UTF-8", () => {
    expect(partitionOf("a", 2 ** 32)).toBe(0x1a80b1b3);
    expect(partitionOf("foobar", 2 ** 32)).toBe(0x0c0da6dc);
    expect(partitionOf("run/abc", 2 ** 32)).toBe(0x9f353e3f);
  });

  it("keys on the name up to its first +", () => {
    expect(partitionOf("run/abc+inbox", 1024)).toBe(partitionOf("run/abc", 1024));
    expect(partitionOf("run/abc+inbox+2", 1024)).toBe(partitionOf("run/abc", 1024));
  });

  it("spreads names that differ only in a counter", () => {
    const counts = new Array<number>(1024).fill(0);
    for (let i = 0; i < 102_400; i++) counts[partitionOf(`tenant-${i}/run`, 1024)]!++;
    const chiSquare = counts.reduce((total, count) => total + (count - 100) ** 2 / 100, 0) / 1023;
    expect(chiSquare).toBeLessThan(1.2);
    expect(Math.max(...counts)).toBeLessThan(150);
  });
});

describe("assertStreamName", () => {
  it("accepts well-formed names", () => {
    expect(() => assertStreamName("run/abc+inbox")).not.toThrow();
    expect(() => assertStreamName("é".repeat(256))).not.toThrow();
  });

  it.each([
    ["empty", ""],
    ["reserved", "$seal"],
    ["NUL", "run/a\0b"],
    ["lone surrogate", "run/\uD800"],
    ["over 512 bytes", "é".repeat(257)],
  ])("rejects %s", (_, name) => {
    expect(() => assertStreamName(name)).toThrow(LedgerMisuse);
  });
});
