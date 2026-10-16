import { describe, expect, it } from "vitest";

import { LedgerUnavailable } from "../../contract.js";
import { createLedger } from "../../engine.js";
import { memory } from "../../memory.js";
import { any, event, fast, scripted } from "./fixtures.js";

describe("engine: identity across a failover", () => {
  it("keeps a commit planned before a lossy failover from landing after it", async () => {
    const store = memory({ partitions: 1 });
    const rival = createLedger(store);
    let held: (() => Promise<boolean>) | undefined;
    const ledger = createLedger(
      scripted(
        {
          commit: async (...args) => {
            if (held) return store.commit(...args);
            held = () => store.commit(...args);
            await rival.append("s/a", any("rival"));
            throw new Error("commit: timed out");
          },
        },
        store,
      ),
      fast(),
    );
    store.checkpoint();
    const result = await ledger.append("s/a", {
      expect: { next: 0 },
      entries: [event("mine")],
      writeId: "mine",
    });
    expect(result.kind).toBe("conflict");

    store.failover();
    expect(await held!()).toBe(false);
    expect(await store.load("s/a")).toMatchObject({ epoch: 1, head: null });
  });

  it("reports the epoch a read, an append and a redaction saw", async () => {
    const store = memory({ partitions: 1 });
    const ledger = createLedger(store);
    expect(await ledger.append("s/a", any("w"))).toMatchObject({ kind: "ok", epoch: 0 });
    expect((await ledger.info("s/a"))?.epoch).toBe(0);
    store.checkpoint();
    store.failover();
    expect((await ledger.info("s/a"))?.epoch).toBe(1);
    expect(await ledger.append("s/a", any("w2"))).toMatchObject({ kind: "ok", epoch: 1 });
    expect(await ledger.redact("s/a", 0)).toMatchObject({ kind: "redacted", epoch: 1 });
    expect(await ledger.redact("s/a", 0)).toEqual({ kind: "already", epoch: 1 });
  });

  it("settles an unknown commit from a dead epoch as never landing: unavailable, not ambiguous", async () => {
    const store = memory({ partitions: 1 });
    let held: (() => Promise<boolean>) | undefined;
    const ledger = createLedger(
      scripted(
        {
          commit: async (...args) => {
            if (held) throw new LedgerUnavailable("not sent");
            held = () => store.commit(...args);
            store.failover();
            throw new Error("commit: timed out");
          },
        },
        store,
      ),
      fast(),
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toBeInstanceOf(LedgerUnavailable);
    expect(await held!()).toBe(false);
    expect((await store.load("s/a", "w")).receipt).toBeNull();
  });
});
