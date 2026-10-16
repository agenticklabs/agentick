import { describe, expect, it } from "vitest";

import {
  assertSha256,
  batchDigest,
  chain,
  FORMAT,
  FORMATS,
  frameDigest,
  genesis,
  sha256,
  type Frame,
} from "../chain.js";

const hash = sha256();
const encode = (text: string) => new TextEncoder().encode(text);
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

const placed: Frame = {
  stream: "order/o-17",
  type: "order.placed",
  dataHash: hash(encode('{"total":4200}')),
  metaHash: null,
  writeId: "w-1",
  snapshot: false,
};
const paid: Frame = {
  stream: "order/o-17",
  type: "order.paid",
  dataHash: hash(encode("{}")),
  metaHash: hash(encode('{"by":"u-1"}')),
  writeId: "w-2",
  snapshot: true,
};

describe("sha256", () => {
  it("resolves the runtime's SHA-256, and checks a supplied hasher against a known vector", () => {
    expect(() => assertSha256(hash)).not.toThrow();
    expect(() => assertSha256((bytes) => bytes.slice(0, 32))).toThrow(TypeError);
  });
});

describe("formats", () => {
  it("knows format 1 and nothing else, and never forgets one", () => {
    expect([...FORMATS.keys()]).toEqual([FORMAT]);
    expect(FORMATS.get(FORMAT)!.chain).toBe(chain);
  });
});

describe("chain", () => {
  // From an independent implementation of the framing in chain.ts. A change here is a
  // change to the on-disk format.
  it("matches the golden vectors", () => {
    const first = frameDigest(hash, placed);
    const second = frameDigest(hash, paid);
    const hash0 = chain(hash, genesis(), 0, first);
    const hash1 = chain(hash, hash0, 1, second);

    expect(hex(first)).toBe("141c418ea210362f0de450d2434a72a8a6f7e01b850b4d456508df7d93a11832");
    expect(hex(hash0)).toBe("26d3f1d365f69950bedeeb73c860fc506febfb88c103e158859f0390f90e71af");
    expect(hex(second)).toBe("c877faed70ec9e494baaf1a946eced1a0d48c297b8a1e38d32673a8fe0d4e22d");
    expect(hex(hash1)).toBe("9484daabd30db0390507591825b1516e10c9114f9cf72248c8242ae7d8c6fcd1");
    expect(hex(batchDigest(hash, [first, second]))).toBe(
      "5a231da3644613b7b7e9bf02df1568d9559311a0c49cd2ff694d3b87e54860ab",
    );
  });

  it("binds every field of the frame", () => {
    const base = hex(frameDigest(hash, placed));
    const variants: Frame[] = [
      { ...placed, stream: "order/o-18" },
      { ...placed, type: "order.placedx" },
      { ...placed, dataHash: paid.dataHash },
      { ...placed, metaHash: hash(encode("")) },
      { ...placed, writeId: "w-9" },
      { ...placed, snapshot: true },
    ];
    for (const variant of variants) expect(hex(frameDigest(hash, variant))).not.toBe(base);
  });

  it("binds the predecessor and the position", () => {
    const frame = frameDigest(hash, placed);
    const base = hex(chain(hash, genesis(), 0, frame));
    expect(hex(chain(hash, new Uint8Array(32).fill(1), 0, frame))).not.toBe(base);
    expect(hex(chain(hash, genesis(), 1, frame))).not.toBe(base);
  });

  it("frames lengths, so field boundaries cannot shift", () => {
    const left = frameDigest(hash, { ...placed, stream: "ab", type: "c" });
    const right = frameDigest(hash, { ...placed, stream: "a", type: "bc" });
    expect(hex(left)).not.toBe(hex(right));
  });

  it("digests a batch in order", () => {
    const first = frameDigest(hash, placed);
    const second = frameDigest(hash, paid);
    expect(hex(batchDigest(hash, [first, second]))).not.toBe(
      hex(batchDigest(hash, [second, first])),
    );
  });

  it("hands out a fresh genesis each time", () => {
    genesis().fill(1);
    expect(genesis()).toEqual(new Uint8Array(32));
  });
});
