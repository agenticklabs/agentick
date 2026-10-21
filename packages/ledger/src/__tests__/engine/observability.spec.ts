import { describe, expect, it } from "vitest";

import { LedgerCorrupt, LedgerUnavailable } from "../../contract.js";
import { createLedger, DEFAULT_BUDGET, type LedgerEvent } from "../../engine.js";
import { memory } from "../../memory.js";
import { partitionOf } from "../../partition.js";
import { any, event, fast, scripted } from "./fixtures.js";

/** Every kind the machine has; a new one is added here or the test below fails. */
const KINDS: LedgerEvent["kind"][] = [
  "admitted",
  "refused",
  "aborted",
  "loaded",
  "loadFailed",
  "decided",
  "commitSent",
  "commitReplied",
  "commitFailed",
  "backoff",
  "settled",
  "fatal",
  "waitArmed",
  "waitWoke",
  "observeFailed",
];

describe("engine: observability", () => {
  it("emits the machine's transitions with their correlation, once each, typed per kind", async () => {
    const events: LedgerEvent[] = [];
    const ledger = createLedger(memory({ partitions: 4 }), { observe: (e) => void events.push(e) });
    await ledger.append("s/a", any("w"), { trace: "trace-1" });
    const kinds = events.map((e) => e.kind);
    expect(kinds).toEqual(["admitted", "loaded", "decided", "commitSent", "commitReplied"]);
    for (const e of events) {
      expect(e).toMatchObject({
        callId: 1,
        stream: "s/a",
        partition: partitionOf("s/a", 4),
        writeId: "w",
        trace: "trace-1",
      });
      expect(e.elapsedMs).toBeGreaterThanOrEqual(0);
    }
    expect(events[1]).toMatchObject({ kind: "loaded", attempt: 1, epoch: 0 });
    expect(events[2]).toMatchObject({ kind: "decided", decision: "write", epoch: 0 });
    expect(events[4]).toMatchObject({ kind: "commitReplied", applied: true, epoch: 0 });
  });

  it("emits refusals, retries and the settlement", async () => {
    const events: LedgerEvent[] = [];
    const store = memory({ partitions: 4 });
    const ledger = createLedger(
      scripted(
        {
          commit: async () => {
            throw new LedgerUnavailable("not sent");
          },
        },
        store,
      ),
      {
        ...fast(),
        observe: (e) => void events.push(e),
        budget: { ...DEFAULT_BUDGET, laneDepth: 1 },
      },
    );
    const first = ledger.append("s/a", any("w"));
    await expect(ledger.append("s/a", any("w2"))).rejects.toBeInstanceOf(LedgerUnavailable);
    await expect(first).rejects.toBeInstanceOf(LedgerUnavailable);
    expect(events).toContainEqual(
      expect.objectContaining({ callId: 2, kind: "refused", reason: "laneDepth" }),
    );
    expect(
      events.filter((e) => e.callId === 1 && e.kind === "commitFailed" && e.outcome === "unsent"),
    ).toHaveLength(5);
    expect(events.filter((e) => e.callId === 1 && e.kind === "backoff")).toHaveLength(4);
    expect(events.at(-1)).toMatchObject({
      callId: 1,
      kind: "settled",
      outcome: "unavailable",
      attempts: 5,
    });
  });

  it("has an event for every kind, and reaches each", async () => {
    const seen = new Set<LedgerEvent["kind"]>();
    const observe = (e: LedgerEvent) => {
      seen.add(e.kind);
      if (e.kind === "loaded" && e.attempt === 1 && e.writeId === "sink") throw new Error("sink");
    };
    const store = memory({ partitions: 1 });
    const ledger = createLedger(store, { observe, budget: { ...DEFAULT_BUDGET, laneDepth: 2 } });
    await ledger.append("s/a", any("sink"));
    const gate = Promise.all([ledger.append("s/a", any("w1")), ledger.append("s/a", any("w1b"))]);
    await expect(ledger.append("s/a", any("w2"))).rejects.toBeInstanceOf(LedgerUnavailable);
    await gate;
    const controller = new AbortController();
    const queued = ledger.append("s/b", any("q"));
    const withdrawn = ledger.append("s/b", any("aborted"), { signal: controller.signal });
    controller.abort(new Error("stop"));
    await queued;
    await expect(withdrawn).rejects.toThrow("stop");
    await expect(
      ledger.append("s/a", { ...any("w1"), entries: [event("other")] }),
    ).rejects.toMatchObject({ code: "write-id-reused" });
    const caughtUp = await ledger.readAll(0, null, { limit: 100 });
    if (caughtUp.kind !== "entries") throw new Error("trimmed");
    const woken = ledger.wait(new Map([[0, caughtUp.next]]));
    await ledger.append("s/a", any("wake"));
    expect(await woken).toEqual([0]);

    let loads = 0;
    const faulty = createLedger(
      scripted(
        {
          load: async (...args) => {
            if (++loads === 1) throw new Error("reset");
            if (loads === 2) throw new LedgerCorrupt("broken");
            return store.load(...args);
          },
          commit: async () => {
            throw new Error("timed out");
          },
        },
        store,
      ),
      { ...fast(), observe },
    );
    await expect(faulty.append("s/c", any("c"))).rejects.toBeInstanceOf(LedgerCorrupt);
    await expect(faulty.append("s/c", any("c2"))).rejects.toMatchObject({ code: "ambiguous" });
    expect([...seen].sort()).toEqual([...KINDS].sort());
  });

  it("swallows and counts a failing observer", async () => {
    let calls = 0;
    let failures = 0;
    const ledger = createLedger(memory({ partitions: 4 }), {
      observe: (e) => {
        calls++;
        if (e.kind === "observeFailed") failures = e.failures;
        else throw new Error("sink down");
      },
    });
    expect((await ledger.append("s/a", any("w"))).kind).toBe("ok");
    expect(calls).toBeGreaterThan(5);
    expect(failures).toBe(5);
  });

  it("joins the engine's gauges to the store's health", async () => {
    const ledger = createLedger(memory({ partitions: 2 }));
    const health = await ledger.health();
    expect(health).toMatchObject({
      inFlightBytes: 0,
      lanes: 0,
      deepestLane: 0,
      reclaimBacklog: 0,
      sweptAt: null,
    });
    expect(health.epoch.size).toBe(2);
  });
});
