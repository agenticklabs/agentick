import { describe, expect, it } from "vitest";

import { sha256 } from "../../chain.js";
import { LedgerIncompatible } from "../../contract.js";
import { createLedger, DEFAULT_BUDGET } from "../../engine.js";
import { DEFAULT_LIMITS } from "../../limits.js";
import { memory } from "../../memory.js";
import { any, declaring, scripted } from "./fixtures.js";

describe("engine: a store's declarations are checked once", () => {
  it("defaults to the memory store, which says so in its guarantees", async () => {
    await using ledger = createLedger();
    expect(ledger.guarantees.durability).toBe("memory");
    expect((await ledger.append("s/a", any("w"))).kind).toBe("ok");
  });

  it("refuses a limit that is not a finite non-negative number", () => {
    expect(() =>
      createLedger(scripted({ limits: { ...DEFAULT_LIMITS, entryBytes: NaN } })),
    ).toThrow(RangeError);
    expect(() =>
      createLedger(scripted({ limits: { ...DEFAULT_LIMITS, streamBytes: -1 } })),
    ).toThrow(RangeError);
  });

  it("refuses entry and batch limits below the portable floor, and lets stream limits be the store's", () => {
    expect(() =>
      createLedger(scripted({ limits: { ...DEFAULT_LIMITS, entryBytes: 1024 } })),
    ).toThrow(/floor/);
    expect(() =>
      createLedger(scripted({ limits: { ...DEFAULT_LIMITS, batchEntries: 10 } })),
    ).toThrow(/floor/);
    expect(() =>
      createLedger(memory({ limits: { streamEntries: 3, streamEntriesSoft: 2 } })),
    ).not.toThrow();
  });

  it("refuses a soft limit above its hard limit, and bad partitions or retention", () => {
    expect(() =>
      createLedger(memory({ limits: { streamBytesSoft: 11, streamBytes: 10 } })),
    ).toThrow(RangeError);
    expect(() => createLedger(scripted({ partitions: 0 }))).toThrow(RangeError);
    expect(() => createLedger(scripted({ partitions: 1.5 }))).toThrow(RangeError);
    expect(() => createLedger(declaring({ retention: NaN }))).toThrow(RangeError);
    expect(() => createLedger(declaring({ retention: "1h" as unknown as number }))).toThrow(
      RangeError,
    );
  });

  it("refuses a retention that does not exceed the append deadline", () => {
    expect(() => createLedger(memory({ retention: 100 }))).toThrow(/retention/);
    expect(() =>
      createLedger(memory({ retention: 100 }), { budget: { ...DEFAULT_BUDGET, deadlineMs: 100 } }),
    ).toThrow(/retention/);
    expect(() =>
      createLedger(memory({ retention: 101 }), { budget: { ...DEFAULT_BUDGET, deadlineMs: 100 } }),
    ).not.toThrow();
  });

  it("refuses a hasher that is not SHA-256", () => {
    expect(() => createLedger(memory(), { hash: (bytes) => bytes.slice(0, 32) })).toThrow(
      TypeError,
    );
    expect(() => createLedger(memory(), { hash: sha256() })).not.toThrow();
  });

  it("refuses a store without an id, or with a format this engine does not know", () => {
    expect(() => createLedger(declaring({ storeId: "" }))).toThrow(RangeError);
    expect(() => createLedger(declaring({ formats: { reads: [1, 7], writes: 1 } }))).toThrow(
      LedgerIncompatible,
    );
    expect(() => createLedger(declaring({ formats: { reads: [1], writes: 2 } }))).toThrow(
      LedgerIncompatible,
    );
  });
});
