import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import {
  LedgerUnavailable,
  type AppendRequest,
  type AppendResult,
  type Ledger,
} from "../../contract.js";
import { createLedger, type LedgerEnv } from "../../engine.js";
import { memory, type MemoryStore } from "../../memory.js";
import type { LedgerStore } from "../../store.js";
import { event, fast, scripted } from "./fixtures.js";
import { recorder, tracesModule, type Recorder } from "./record.js";

/**
 * Runs of the real engine against scripted stores, recorded as `specs/EngineTraces.tla` and
 * checked by TLC against `EngineOverStore.tla` (`specs/EngineTrace.tla`): every transition the
 * code took is an action the model allows. The requests are the model's three — `w1` fenced
 * on an empty stream, `w2` unfenced, `w3` fenced on the one-entry prefix its caller read.
 */
const FILE = new URL("../../../specs/EngineTraces.tla", import.meta.url);

const w1: AppendRequest = { expect: { next: 0 }, entries: [event("one")], writeId: "w1" };
const w2: AppendRequest = { expect: "any", entries: [event("two")], writeId: "w2" };
const w3 = (lastHash: Uint8Array): AppendRequest => ({
  expect: { next: 1, lastHash },
  entries: [event("three")],
  writeId: "w3",
});

/** The append landed, with these fields of its `ok`. */
const landed = (result: AppendResult, fields: Partial<Extract<AppendResult, { kind: "ok" }>>) => {
  assert.equal(result.kind, "ok");
  for (const [key, value] of Object.entries(fields)) {
    assert.equal(result[key as keyof typeof result], value, key);
  }
};

interface World {
  readonly store: MemoryStore;
  readonly rec: Recorder;
  /** A ledger on `host`, over `store` or a scripted view of it. */
  host(name: string, view?: LedgerStore): Ledger;
  /** The hash the caller of `w3` read: the stream has exactly one entry. */
  prefix(): Promise<Uint8Array>;
}

const world = (): World => {
  const store = memory({ partitions: 1 });
  const rec = recorder();
  const env = (name: string): Partial<LedgerEnv> => ({
    ...fast(),
    random: () => 0.5,
    observe: rec.observe(name),
  });
  return {
    store,
    rec,
    host: (name, view = store) => createLedger(view, env(name)),
    prefix: async () => {
      const head = (await store.load("s")).head!;
      assert.equal(head.next, 1);
      return head.lastHash;
    },
  };
};

const SCENARIOS: Record<string, (w: World) => Promise<void>> = {
  async clean(w) {
    assert.equal((await w.host("a").append("s", w1)).kind, "ok");
  },

  async "prefix-ok"(w) {
    const a = w.host("a");
    await a.append("s", w1);
    assert.equal((await a.append("s", w3(await w.prefix()))).kind, "ok");
  },

  async "prefix-conflict"(w) {
    const a = w.host("a");
    await a.append("s", w1);
    const fence = await w.prefix();
    await w.host("b").append("s", w2);
    assert.equal((await a.append("s", w3(fence))).kind, "conflict");
  },

  async "fence-conflict"(w) {
    await w.host("a").append("s", w2);
    assert.equal((await w.host("b").append("s", w1)).kind, "conflict");
  },

  async "load-failed-once"(w) {
    let failed = false;
    const view = scripted(
      {
        load: async (...args) => {
          if (!failed) {
            failed = true;
            throw new Error("connection reset");
          }
          return w.store.load(...args);
        },
      },
      w.store,
    );
    assert.equal((await w.host("a", view).append("s", w1)).kind, "ok");
  },

  async "reply-lost"(w) {
    let lost = false;
    const view = scripted(
      {
        commit: async (...args) => {
          const applied = await w.store.commit(...args);
          if (!lost) {
            lost = true;
            throw new Error("reply lost");
          }
          return applied;
        },
      },
      w.store,
    );
    landed(await w.host("a", view).append("s", w2), { replayed: false });
  },

  async "duplicate-false"(w) {
    const view = scripted(
      {
        commit: async (...args) => {
          await w.store.commit(...args);
          return w.store.commit(...args);
        },
      },
      w.store,
    );
    landed(await w.host("a", view).append("s", w2), { replayed: false });
  },

  async "contended-then-ok"(w) {
    const b = w.host("b");
    let rival = false;
    const view = scripted(
      {
        commit: async (...args) => {
          if (!rival) {
            rival = true;
            await b.append("s", w1);
          }
          return w.store.commit(...args);
        },
      },
      w.store,
    );
    landed(await w.host("a", view).append("s", w2), { first: 1 });
  },

  async "unknown-then-conflict"(w) {
    const b = w.host("b");
    let rival = false;
    const view = scripted(
      {
        commit: async () => {
          if (!rival) {
            rival = true;
            await b.append("s", w2);
          }
          throw new Error("timed out");
        },
      },
      w.store,
    );
    assert.equal((await w.host("a", view).append("s", w1)).kind, "conflict");
  },

  async "unsent-unavailable"(w) {
    const view = scripted(
      {
        commit: async () => {
          throw new LedgerUnavailable("not sent");
        },
      },
      w.store,
    );
    await assert.rejects(w.host("a", view).append("s", w1), { code: "unavailable", attempts: 5 });
  },

  async "unknown-ambiguous"(w) {
    const view = scripted(
      {
        commit: async () => {
          throw new Error("timed out");
        },
      },
      w.store,
    );
    await assert.rejects(w.host("a", view).append("s", w1), { code: "ambiguous", attempts: 5 });
  },

  async "unknown-landed-at-settle"(w) {
    let commits = 0;
    const view = scripted(
      {
        commit: async (...args) => {
          if (++commits === 5) await w.store.commit(...args);
          throw new Error("timed out");
        },
      },
      w.store,
    );
    landed(await w.host("a", view).append("s", w1), { replayed: false });
  },

  async "unknown-moved-unavailable"(w) {
    const b = w.host("b");
    let loads = 0;
    const view = scripted(
      {
        load: async (...args) => {
          if (++loads === 6) await b.append("s", w2);
          return w.store.load(...args);
        },
        commit: async () => {
          throw new Error("timed out");
        },
      },
      w.store,
    );
    await assert.rejects(w.host("a", view).append("s", w1), { code: "unavailable", attempts: 5 });
  },

  async "failover-between-calls"(w) {
    w.store.checkpoint();
    await w.host("a").append("s", w1);
    w.store.failover();
    landed(await w.host("b").append("s", w2), { epoch: 1, first: 0 });
  },

  async "failover-mid-flight"(w) {
    w.store.checkpoint();
    let lost = false;
    const view = scripted(
      {
        commit: async (...args) => {
          const applied = await w.store.commit(...args);
          if (!lost) {
            lost = true;
            w.store.failover();
            throw new Error("reply lost");
          }
          return applied;
        },
      },
      w.store,
    );
    landed(await w.host("a", view).append("s", w2), { epoch: 1, replayed: false });
  },

  async "replay-across-hosts"(w) {
    await w.host("a").append("s", w1);
    landed(await w.host("b").append("s", w1), { replayed: true, first: 0 });
  },

  async "prefix-on-empty-conflict"(w) {
    assert.equal((await w.host("a").append("s", w3(new Uint8Array(32)))).kind, "conflict");
  },

  async "fenced-false-then-conflict"(w) {
    const b = w.host("b");
    let rival = false;
    const view = scripted(
      {
        commit: async (...args) => {
          if (!rival) {
            rival = true;
            await b.append("s", w2);
          }
          return w.store.commit(...args);
        },
      },
      w.store,
    );
    assert.equal((await w.host("a", view).append("s", w1)).kind, "conflict");
  },

  async "unknown-then-unsent-settles"(w) {
    let commits = 0;
    const view = scripted(
      {
        commit: async () => {
          if (++commits === 1) throw new Error("timed out");
          throw new LedgerUnavailable("not sent");
        },
      },
      w.store,
    );
    await assert.rejects(w.host("a", view).append("s", w1), { code: "ambiguous", attempts: 5 });
  },

  async "settle-load-fails"(w) {
    let loads = 0;
    const view = scripted(
      {
        load: async (...args) => {
          if (++loads === 6) throw new Error("reset");
          return w.store.load(...args);
        },
        commit: async () => {
          throw new Error("timed out");
        },
      },
      w.store,
    );
    await assert.rejects(w.host("a", view).append("s", w1), { code: "ambiguous", attempts: 5 });
  },

  async "unknown-failover-unavailable"(w) {
    w.store.checkpoint();
    let loads = 0;
    const view = scripted(
      {
        load: async (...args) => {
          if (++loads === 6) w.store.failover();
          return w.store.load(...args);
        },
        commit: async () => {
          throw new Error("timed out");
        },
      },
      w.store,
    );
    await assert.rejects(w.host("a", view).append("s", w1), { code: "unavailable", attempts: 5 });
  },

  async "load-failed-mid-rounds"(w) {
    let loads = 0;
    let commits = 0;
    const view = scripted(
      {
        load: async (...args) => {
          if (++loads === 2) throw new Error("reset");
          return w.store.load(...args);
        },
        commit: async (...args) => {
          if (++commits === 1) throw new Error("timed out");
          return w.store.commit(...args);
        },
      },
      w.store,
    );
    landed(await w.host("a", view).append("s", w2), { first: 0 });
  },

  async "same-wid-second-host-while-unknown"(w) {
    const b = w.host("b");
    let first = true;
    const view = scripted(
      {
        commit: async () => {
          if (first) {
            first = false;
            await b.append("s", w1);
          }
          throw new Error("timed out");
        },
      },
      w.store,
    );
    landed(await w.host("a", view).append("s", w1), { replayed: false, first: 0 });
  },
};

describe("engine: recorded runs for the model", () => {
  const recorded = new Map<string, { rows: readonly string[]; engines: number }>();

  it.each(Object.entries(SCENARIOS))("%s", async (name, scenario) => {
    const w = world();
    await scenario(w);
    recorded.set(name, { rows: w.rec.rows, engines: w.rec.engines() });
  });

  it("specs/EngineTraces.tla is the recording of these scenarios (regenerate with `pnpm traces`)", async () => {
    const traces = Object.keys(SCENARIOS).map((name) => {
      const trace = recorded.get(name);
      if (!trace) throw new Error(`${name} was not recorded`);
      return { name, ...trace };
    });
    const text = tracesModule(traces);
    if (process.env.LEDGER_WRITE_TRACES) await writeFile(FILE, text);
    const committed = await readFile(FILE, "utf8").catch(() => "");
    expect(committed).toBe(text);
  });
});
