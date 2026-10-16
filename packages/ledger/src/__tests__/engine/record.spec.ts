import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import type { LedgerEvent } from "../../engine.js";
import { recorder } from "./record.js";

const SPEC = new URL("../../../specs/EngineTrace.tla", import.meta.url);

const call = { callId: 1, elapsedMs: 0, stream: "s", partition: 0, writeId: "w1" };
/** One event of every kind the recorder writes, with every optional field present somewhere. */
const EVENTS: LedgerEvent[] = [
  { ...call, kind: "admitted" },
  { ...call, kind: "loaded", attempt: 1, epoch: 0, next: 0 },
  { ...call, kind: "loadFailed", attempt: 1 },
  { ...call, kind: "decided", attempt: 1, epoch: 0, decision: "write" },
  { ...call, kind: "commitSent", attempt: 1, epoch: 0 },
  { ...call, kind: "commitReplied", attempt: 1, epoch: 0, applied: true },
  { ...call, kind: "commitFailed", attempt: 1, epoch: 0, outcome: "unknown" },
  { ...call, kind: "backoff", attempt: 1, ms: 1 },
  { ...call, kind: "settled", outcome: "ok", attempts: 1, epoch: 0, next: 1 },
  { ...call, kind: "settled", outcome: "unavailable", attempts: 1 },
];

describe("engine: the trace recorder against the trace spec", () => {
  it("writes every field EngineTrace.tla reads, and nothing it does not", async () => {
    const rec = recorder();
    const observe = rec.observe("a");
    for (const event of EVENTS) observe(event);
    const written = new Set(
      rec.rows.flatMap((row) => [...row.matchAll(/(\w+) \|->/g)].map((m) => m[1]!)),
    );
    const spec = await readFile(SPEC, "utf8");
    const read = new Set([...spec.matchAll(/\bev\.(\w+)/g)].map((m) => m[1]!));
    expect([...read].sort()).toEqual([...written].sort());
  });

  it("names engines by the order calls were admitted, across hosts", () => {
    const rec = recorder();
    const a = rec.observe("a");
    const b = rec.observe("b");
    b({ ...call, kind: "admitted", callId: 1 });
    a({ ...call, kind: "admitted", callId: 1 });
    a({ ...call, kind: "admitted", callId: 2 });
    expect(rec.rows.map((r) => /e \|-> "(e\d)"/.exec(r)![1])).toEqual(["e1", "e2", "e3"]);
    expect(rec.engines()).toBe(3);
  });

  it("refuses a host named twice and an event the model does not know", () => {
    const rec = recorder();
    const observe = rec.observe("a");
    expect(() => rec.observe("a")).toThrow(/already recording/);
    expect(() => observe({ ...call, kind: "refused", reason: "laneDepth" })).toThrow(
      /outside what EngineOverStore.tla models/,
    );
  });
});
