import { describe, expect, it } from "vitest";
import { failed, interrupted, succeeded } from "../runtime/outcome.ts";
import { MemoryJournal } from "../substrate/journal.ts";

const op = (id: string, name = "session:test") => ({ id, name });

describe("journal — append/read invariants", () => {
  it("read reflects appended events in order", () => {
    const j = new MemoryJournal();
    const a = j.start(op("op-1"), "d");
    j.start(op("op-2"), "d");
    j.end(a, succeeded(1));
    expect(j.read().map((e) => e.op.id)).toEqual(["op-1", "op-2"]);
  });

  it("read with surface filter narrows to matching events (surface is the op-name prefix up to the first colon)", () => {
    const j = new MemoryJournal();
    j.start(op("a", "session:send"), "d");
    j.start(op("b", "tool:dispatch"), "d");
    j.start(op("c", "session:end"), "d");
    expect(j.read({ prefix: "session:" }).map((e) => e.op.id)).toEqual(["a", "c"]);
  });

  it("read with name.prefix matches hierarchically", () => {
    const j = new MemoryJournal();
    j.start(op("1", "tool:dispatch:invoke"), "d");
    j.start(op("2", "session:lifecycle:mount"), "d");
    expect(j.read({ prefix: "tool:" }).map((e) => e.op.id)).toEqual(["1"]);
  });

  it("read with scope matches by-key (the execution id)", () => {
    const j = new MemoryJournal();
    j.start(op("1"), "d", { executionId: "exec-1" });
    j.start(op("2"), "d", { executionId: "exec-2" });
    expect(j.read({ executionId: "exec-1" }).map((e) => e.op.id)).toEqual(["1"]);
  });
});

describe("journal — idempotency", () => {
  it("a second end on the same record is rejected", () => {
    const j = new MemoryJournal();
    const record = j.start(op("op-1"), "d");
    j.end(record, succeeded(1));
    expect(() => j.end(record, succeeded(2))).toThrow(/already ended/);
    expect(j.lookupTerminal("op-1")).toEqual(succeeded(1));
  });

  it("lookupTerminal returns Some after terminal append", () => {
    const j = new MemoryJournal();
    const record = j.start(op("op-42"), "d");
    expect(j.lookupTerminal("op-42")).toBeUndefined();
    j.end(record, succeeded(7));
    expect(j.lookupTerminal("op-42")).toEqual({ kind: "succeeded", value: 7 });
  });

  it("lookupTerminal round-trips every terminal outcome faithfully", () => {
    const j = new MemoryJournal();
    const structured = { ok: true, ids: ["a", "b"], nested: { n: 1 } };
    const cases = [
      ["t-succ", succeeded(7)],
      ["t-struct", succeeded(structured)],
      ["t-fail", failed({ message: "boom" })],
      ["t-cancel", interrupted("user")],
    ] as const;
    for (const [id, outcome] of cases) j.end(j.start(op(id), "d"), outcome);
    for (const [id, outcome] of cases) expect(j.lookupTerminal(id)).toEqual(outcome);
  });

  it("lookupTerminal returns none for unknown opId", () => {
    expect(new MemoryJournal().lookupTerminal("never")).toBeUndefined();
  });
});

describe("journal — tail subscription", () => {
  it("tail yields events appended after subscription", async () => {
    const j = new MemoryJournal();
    j.start(op("before"), "d");
    const reader = j.tail().getReader();
    j.start(op("live"), "d");
    expect((await reader.read()).value?.op.id).toBe("live");
    await reader.cancel();
  });

  it("tail respects query filter", async () => {
    const j = new MemoryJournal();
    const tail = j.tail({ prefix: "tool:" });
    j.start(op("s", "session:x"), "d");
    j.start(op("t", "tool:x"), "d");
    const reader = tail.getReader();
    expect((await reader.read()).value?.op.id).toBe("t");
    await reader.cancel();
  });
});

describe("journal — crash recovery", () => {
  it("findOrphaned returns ops with requested but no terminal", () => {
    const j = new MemoryJournal();
    j.start(op("op-A"), "d");
    j.end(j.start(op("op-B"), "d"), succeeded(undefined));
    expect(j.findOrphaned().map((e) => e.op.id)).toEqual(["op-A"]);
  });

  it("findOrphaned filters by olderThan (excludes recent entries)", () => {
    const j = new MemoryJournal();
    j.start(op("op-fresh"), "d");
    expect(j.findOrphaned(1_000_000)).toHaveLength(0);
  });
});
