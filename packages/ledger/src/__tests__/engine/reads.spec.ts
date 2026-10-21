import { describe, expect, it } from "vitest";

import { LedgerUnavailable, type Cursor } from "../../contract.js";
import { createLedger, DEFAULT_BUDGET } from "../../engine.js";
import { memory } from "../../memory.js";
import { partitionOf } from "../../partition.js";
import { raced } from "../../testing/shared.js";
import { any, scripted } from "./fixtures.js";

describe("engine: reads", () => {
  it("reports a read the store failed as unavailable, never ambiguous, naming the stream", async () => {
    const ledger = createLedger(
      scripted({
        load: async () => {
          throw new Error("connection reset");
        },
      }),
    );
    await expect(ledger.info("s/a")).rejects.toMatchObject({
      code: "unavailable",
      stream: "s/a",
    });
  });

  it("passes through an error from another copy of the package unchanged", async () => {
    const foreign = Object.assign(new Error("foreign"), {
      [Symbol.for("@agentick/ledger/error")]: true,
      code: "unavailable",
    });
    const ledger = createLedger(
      scripted({
        load: async () => {
          throw foreign;
        },
      }),
    );
    await expect(ledger.info("s/a")).rejects.toBe(foreign);
  });
});

describe("engine: wait", () => {
  it("does not lose a commit that lands while it is checking", async () => {
    const store = memory({ partitions: 1 });
    const other = createLedger(store);
    let landedDuringCheck = false;
    const ledger = createLedger(
      scripted(
        {
          behind: async (cursors) => {
            const stale = await store.behind(cursors);
            if (!landedDuringCheck) {
              landedDuringCheck = true;
              await other.append("s/a", any("w"));
            }
            return stale;
          },
        },
        store,
      ),
    );
    const partition = partitionOf("s/a", 1);
    const { next } = (await ledger.readAll(partition, null)) as { next: Cursor };
    expect(await raced(ledger.wait(new Map([[partition, next]])))).toBe("woken");
  });

  it("rejects as unavailable when the store's wait fails", async () => {
    const ledger = createLedger(
      scripted({
        wait: async () => {
          throw new Error("LISTEN connection dropped");
        },
      }),
    );
    await expect(ledger.wait(new Map([[0, null]]))).rejects.toBeInstanceOf(LedgerUnavailable);
  });

  it("polls a store without wait at the configured interval", async () => {
    const sleeps: number[] = [];
    const { wait: _, ...store } = memory({ partitions: 1 });
    const ledger = createLedger(store, {
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 2) await createLedger(store).append("s/a", any("w"));
      },
      budget: { ...DEFAULT_BUDGET, pollMs: 40 },
    });
    expect(await ledger.wait(new Map([[0, null]]))).toEqual([0]);
    expect(sleeps).toEqual([40, 40]);
  });
});
