import { describe, expect, it } from "vitest";

import { LedgerAmbiguous, LedgerCorrupt, LedgerUnavailable } from "../../contract.js";
import { createLedger, type LedgerEvent } from "../../engine.js";
import { memory } from "../../memory.js";
import { any, event, fast, scripted } from "./fixtures.js";

describe("engine: the retry machine", () => {
  it("resolves a commit whose reply was lost by its receipt", async () => {
    const store = memory({ partitions: 4 });
    let lost = false;
    const ledger = createLedger(
      scripted(
        {
          commit: async (...args) => {
            await store.commit(...args);
            if (!lost) {
              lost = true;
              throw new Error("reply lost");
            }
            return true;
          },
        },
        store,
      ),
    );
    expect(
      await ledger.append("s/a", { expect: { next: 0 }, entries: [event("a")], writeId: "w" }),
    ).toMatchObject({ kind: "ok", first: 0, replayed: false });
    expect((await store.load("s/a")).head?.next).toBe(1);
  });

  it("settles a LedgerAmbiguous thrown by the store through the receipt, not by rethrowing it", async () => {
    const store = memory({ partitions: 4 });
    const ledger = createLedger(
      scripted(
        {
          commit: async (...args) => {
            await store.commit(...args);
            throw new LedgerAmbiguous("commit_unknown_result");
          },
        },
        store,
      ),
      fast(),
    );
    expect(await ledger.append("s/a", any("w"))).toMatchObject({
      kind: "ok",
      first: 0,
      replayed: false,
    });
  });

  it("reports ambiguous when no attempt can tell whether a commit landed", async () => {
    const ledger = createLedger(
      scripted({
        commit: async () => {
          throw new Error("reply lost");
        },
      }),
      fast(),
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toMatchObject({
      code: "ambiguous",
      stream: "s/a",
      writeId: "w",
      attempts: 5,
      epoch: 0,
    });
  });

  it("reports unavailable, and writes nothing, when every commit is refused unsent", async () => {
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
      fast(),
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toBeInstanceOf(LedgerUnavailable);
    expect((await store.load("s/a", "w")).receipt).toBeNull();
  });

  it("reports unavailable, not written, when contention never relents within the deadline", async () => {
    const store = memory({ partitions: 4 });
    const rival = createLedger(store);
    let commits = 0;
    const ledger = createLedger(
      scripted(
        {
          commit: async () => {
            commits++;
            await rival.append("s/a", any(`rival-${commits}`));
            return false;
          },
        },
        store,
      ),
      fast(),
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toBeInstanceOf(LedgerUnavailable);
    expect(commits).toBe(5);
    expect((await store.load("s/a", "w")).receipt).toBeNull();
  });

  it("says unavailable, not ambiguous, once the head moved past every commit it sent", async () => {
    const store = memory({ partitions: 4 });
    const rival = createLedger(store);
    let commits = 0;
    const ledger = createLedger(
      scripted(
        {
          commit: async () => {
            await rival.append("s/a", any(`rival-${++commits}`));
            throw new Error("timed out");
          },
        },
        store,
      ),
      fast(),
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toBeInstanceOf(LedgerUnavailable);
  });

  it("settles a commit that landed on the last attempt by one more load", async () => {
    const store = memory({ partitions: 4 });
    let commits = 0;
    const ledger = createLedger(
      scripted(
        {
          commit: async (...args) => {
            if (++commits === 5) await store.commit(...args);
            throw new Error("timed out");
          },
        },
        store,
      ),
      fast(),
    );
    expect(await ledger.append("s/a", any("w"))).toMatchObject({
      kind: "ok",
      first: 0,
      replayed: false,
    });
  });

  it("surfaces a corrupt store at the settling load, not ambiguous", async () => {
    const store = memory({ partitions: 4 });
    let loads = 0;
    const ledger = createLedger(
      scripted(
        {
          load: async (...args) => {
            if (++loads > 5) throw new LedgerCorrupt("broken at settle");
            return store.load(...args);
          },
          commit: async () => {
            throw new Error("timed out");
          },
        },
        store,
      ),
      fast(),
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toBeInstanceOf(LedgerCorrupt);
  });

  it("does not trust a false that a duplicated commit returns", async () => {
    const store = memory({ partitions: 4 });
    let loads = 0;
    const ledger = createLedger(
      scripted(
        {
          load: async (...args) => {
            if (++loads > 1) throw new Error("connection reset");
            return store.load(...args);
          },
          commit: async (...args) => {
            await store.commit(...args);
            return store.commit(...args);
          },
        },
        store,
      ),
      fast(),
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toBeInstanceOf(LedgerAmbiguous);
    expect((await store.load("s/a", "w")).receipt).not.toBeNull();
  });

  it("backs off between contended retries of an unfenced append, jittered, capped, and never after a fenced false", async () => {
    const store = memory({ partitions: 4 });
    const rival = createLedger(store);
    const sleeps: number[] = [];
    let t = 0;
    const contended = (random: number) =>
      createLedger(
        scripted(
          {
            commit: async () => {
              await rival.append("s/a", any(`rival-${t}`));
              return false;
            },
          },
          store,
        ),
        {
          now: () => t,
          random: () => random,
          sleep: async (ms) => void (sleeps.push(ms), (t += 100)),
        },
      );
    await expect(contended(1).append("s/a", any("w"))).rejects.toBeInstanceOf(LedgerUnavailable);
    expect(sleeps.slice(0, 8)).toEqual([2, 4, 8, 16, 32, 64, 128, 250]);
    expect(Math.max(...sleeps)).toBe(250);
    sleeps.length = 0;
    await expect(contended(0.5).append("s/a", any("w2"))).rejects.toBeInstanceOf(LedgerUnavailable);
    expect(sleeps.slice(0, 3)).toEqual([1, 2, 4]);
    sleeps.length = 0;
    expect(
      (
        await contended(1).append("s/a", {
          expect: { next: 0 },
          entries: [event("f")],
          writeId: "fenced",
        })
      ).kind,
    ).toBe("conflict");
    expect(sleeps).toEqual([]);
  });

  it("stops retrying when the ledger is disposed: the backoff is cut short and the machine settles", async () => {
    const store = memory({ partitions: 4 });
    let aborted = false;
    let disposing = false;
    let roundTripsAfterDispose = 0;
    const ledger = createLedger(
      scripted(
        {
          load: async (...args) => {
            if (disposing) roundTripsAfterDispose++;
            return store.load(...args);
          },
          commit: async () => {
            if (disposing) roundTripsAfterDispose++;
            throw new LedgerUnavailable("not sent");
          },
        },
        store,
      ),
      {
        sleep: (_, signal) =>
          new Promise((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener("abort", () => ((aborted = true), resolve()), { once: true });
          }),
      },
    );
    const pending = ledger.append("s/a", any("w"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    disposing = true;
    const started = performance.now();
    await ledger[Symbol.asyncDispose]();
    await expect(pending).rejects.toBeInstanceOf(LedgerUnavailable);
    expect(aborted).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
    expect(roundTripsAfterDispose).toBe(0);
  });

  it("completes a round that began before the deadline, even when the backoff outlasts it", async () => {
    let t = 0;
    let commits = 0;
    const ledger = createLedger(
      scripted({
        commit: async () => {
          commits++;
          throw new LedgerUnavailable("not sent");
        },
      }),
      { now: () => t, sleep: async () => void (t += 2_500) },
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toMatchObject({
      code: "unavailable",
      attempts: 2,
    });
    expect(commits).toBe(2);
  });

  it("retries a load that failed with LedgerAmbiguous: a read leaves nothing ambiguous", async () => {
    const store = memory({ partitions: 4 });
    let loads = 0;
    const ledger = createLedger(
      scripted(
        {
          load: async (...args) => {
            if (++loads === 1) throw new LedgerAmbiguous("flaky read");
            return store.load(...args);
          },
        },
        store,
      ),
      fast(),
    );
    expect((await ledger.append("s/a", any("w"))).kind).toBe("ok");
    expect(loads).toBe(2);
  });

  it("surfaces a store's corrupt or misuse error at once, without retrying", async () => {
    let loads = 0;
    const ledger = createLedger(
      scripted({
        load: async () => {
          loads++;
          throw new LedgerCorrupt("broken");
        },
      }),
      fast(),
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toMatchObject({
      code: "corrupt",
      stream: "s/a",
      writeId: "w",
    });
    expect(loads).toBe(1);
  });

  it("tags a fatal error with the round it happened in, from a load or a commit", async () => {
    const store = memory({ partitions: 4 });
    const events: LedgerEvent[] = [];
    let loads = 0;
    const onLoad = createLedger(
      scripted(
        {
          load: async (...args) => {
            if (++loads === 1) throw new Error("reset");
            if (loads === 2) throw new LedgerCorrupt("broken");
            return store.load(...args);
          },
        },
        store,
      ),
      { ...fast(), observe: (e) => void events.push(e) },
    );
    await expect(onLoad.append("s/a", any("w"))).rejects.toMatchObject({
      code: "corrupt",
      attempts: 2,
    });
    expect(events.at(-1)).toMatchObject({ kind: "fatal", code: "corrupt", attempts: 2 });

    events.length = 0;
    let commits = 0;
    const onCommit = createLedger(
      scripted(
        {
          commit: async () => {
            commits++;
            throw new LedgerCorrupt("rejected");
          },
        },
        store,
      ),
      { ...fast(), observe: (e) => void events.push(e) },
    );
    await expect(onCommit.append("s/a", any("w"))).rejects.toMatchObject({
      code: "corrupt",
      attempts: 1,
    });
    expect(commits).toBe(1);
    expect(events.map((e) => e.kind)).toEqual([
      "admitted",
      "loaded",
      "decided",
      "commitSent",
      "fatal",
    ]);
  });

  it("refuses a reused writeId found at settle as misuse, having settled nothing", async () => {
    const store = memory({ partitions: 4 });
    await createLedger(store).append("s/a", { ...any("w"), entries: [event("other")] });
    const events: LedgerEvent[] = [];
    let loads = 0;
    const ledger = createLedger(
      scripted(
        {
          load: async (...args) => {
            const loaded = await store.load(...args);
            return ++loads <= 5 ? { ...loaded, receipt: null } : loaded;
          },
          commit: async () => {
            throw new Error("timed out");
          },
        },
        store,
      ),
      { ...fast(), observe: (e) => void events.push(e) },
    );
    await expect(ledger.append("s/a", any("w"))).rejects.toMatchObject({
      code: "write-id-reused",
      attempts: 5,
    });
    expect(events.filter((e) => e.kind === "settled")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ kind: "fatal", code: "write-id-reused", attempts: 5 });
  });

  it("queues appends from one ledger to a stream instead of racing them", async () => {
    const store = memory({ partitions: 4 });
    let commits = 0;
    const ledger = createLedger(
      scripted({ commit: (...args) => (commits++, store.commit(...args)) }, store),
    );
    await Promise.all(Array.from({ length: 50 }, (_, i) => ledger.append("s/a", any(`${i}`))));
    expect(commits).toBe(50);
  });
});
