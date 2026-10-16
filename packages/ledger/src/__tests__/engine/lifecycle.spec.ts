import { describe, expect, it } from "vitest";

import { LedgerUnavailable } from "../../contract.js";
import { createLedger } from "../../engine.js";
import { memory } from "../../memory.js";
import { any, scripted } from "./fixtures.js";

describe("engine: lifecycle", () => {
  it("disposes the store it owns", async () => {
    let disposed = false;
    const ledger = createLedger(
      scripted({
        async [Symbol.asyncDispose]() {
          disposed = true;
        },
      }),
    );
    await ledger[Symbol.asyncDispose]();
    expect(disposed).toBe(true);
  });

  it("refuses calls after disposal even when the store does not close", async () => {
    const store = memory({ partitions: 4 });
    const ledger = createLedger(scripted({ async [Symbol.asyncDispose]() {} }, store));
    await ledger[Symbol.asyncDispose]();
    await expect(ledger.info("s/a")).rejects.toBeInstanceOf(LedgerUnavailable);
    await expect(ledger.append("s/a", any("w"))).rejects.toBeInstanceOf(LedgerUnavailable);
  });
});
