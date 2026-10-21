import { describe, expect, it } from "vitest";

import { LedgerMisuse, type AppendResult, type Head } from "../contract.js";
import { emptyHead } from "../head.js";
import {
  FIRST,
  START,
  step,
  type Committing,
  type Decision,
  type Input,
  type Loading,
  type Machine,
  type PlannedCommit,
  type Rules,
  type Settling,
} from "../machine.js";
import type { HeadId, Loaded, Receipt } from "../store.js";

const head = (next: number, format = 1): Head => ({ ...emptyHead(format), next });
const loaded = (epoch: number, next: number, receipt: Receipt | null = null): Loaded => ({
  epoch,
  head: next === 0 ? null : head(next),
  receipt,
});
const headId = (epoch: number, next: number): HeadId => {
  const h = head(next);
  return { epoch, next, lastHash: h.lastHash };
};
const ok: AppendResult = {
  kind: "ok",
  first: 0,
  last: 0,
  next: 1,
  lastHash: new Uint8Array(32),
  epoch: 0,
  replayed: false,
  bytes: 1,
  nearLimit: false,
};
const conflict: AppendResult = {
  kind: "conflict",
  next: 1,
  lastHash: new Uint8Array(32),
  epoch: 0,
};
const receipt: Receipt = {
  writeId: "w",
  first: 0,
  last: 0,
  prevHash: new Uint8Array(32),
  lastHash: new Uint8Array(32),
  digest: new Uint8Array(32),
  format: 1,
};
const planned: PlannedCommit = {
  ifHead: headId(0, 0),
  write: { partition: 0, head: head(1), entries: [], receipt },
  result: ok,
};
const reused = new LedgerMisuse("write-id-reused", "w wrote something else");

/** Rules that record what they were asked and answer as told. */
const rules = (
  decision: Decision = { commit: planned },
  replay: Exclude<Decision, { commit: unknown }> = { ...ok, replayed: true },
): Rules & { asked: boolean[] } => {
  const asked: boolean[] = [];
  return {
    asked,
    decide: (_, byEarlierCall) => {
      asked.push(byEarlierCall);
      return decision;
    },
    replay: () => replay,
    unfenced: true,
  };
};

const inLoad = (attempt: number, unresolved?: HeadId, cause?: unknown): Loading => ({
  phase: "load",
  attempt,
  unresolved,
  cause,
});
const inCommit = (attempt: number, unresolved?: HeadId, cause?: unknown): Committing => ({
  phase: "commit",
  attempt,
  unresolved,
  cause,
  planned,
});
const inSettle = (attempt: number, unresolved: HeadId, cause?: unknown): Settling => ({
  phase: "settle",
  attempt,
  unresolved,
  cause,
});
const DONE: Machine = { phase: "done" };

describe("machine: the append machine as a table", () => {
  it("starts before the first round, whose load is the first effect", () => {
    expect(START).toEqual({ phase: "load", attempt: 0, unresolved: undefined, cause: undefined });
    expect(FIRST).toEqual({ kind: "load", round: 1 });
  });

  describe("load", () => {
    it("loaded, decided to a result: returns it, having said loaded and decided", () => {
      const r = rules(conflict);
      expect(step(r, START, { kind: "loaded", loaded: loaded(0, 1) })).toEqual({
        state: DONE,
        effect: { kind: "return", result: conflict },
        said: [
          { kind: "loaded", attempt: 1, epoch: 0, next: 1 },
          { kind: "decided", attempt: 1, epoch: 0, decision: "conflict" },
        ],
      });
      expect(r.asked).toEqual([true]);
    });

    it("loaded, decided to a commit: sends it, having said loaded, decided=write and commitSent", () => {
      expect(step(rules(), inLoad(2), { kind: "loaded", loaded: loaded(3, 0) })).toEqual({
        state: inCommit(3),
        effect: { kind: "commit", round: 3, planned },
        said: [
          { kind: "loaded", attempt: 3, epoch: 3, next: 0 },
          { kind: "decided", attempt: 3, epoch: 3, decision: "write" },
          { kind: "commitSent", attempt: 3, epoch: 3 },
        ],
      });
    });

    it("loaded with a commit unresolved: the decision is told a receipt would be this call's own", () => {
      const r = rules({ ...ok, replayed: false });
      expect(
        step(r, inLoad(1, headId(0, 0)), { kind: "loaded", loaded: loaded(0, 1, receipt) }),
      ).toEqual({
        state: DONE,
        effect: { kind: "return", result: { ...ok, replayed: false } },
        said: [
          { kind: "loaded", attempt: 2, epoch: 0, next: 1 },
          { kind: "decided", attempt: 2, epoch: 0, decision: "ok" },
        ],
      });
      expect(r.asked).toEqual([false]);
    });

    it("loaded with a commit unresolved: it stays open in the same world and closes once the head or epoch moved", () => {
      const same = step(rules(), inLoad(1, headId(0, 0)), {
        kind: "loaded",
        loaded: loaded(0, 0),
      });
      expect(same.state).toEqual(inCommit(2, headId(0, 0)));
      expect(same.effect).toEqual({ kind: "commit", round: 2, planned });

      const moved = step(rules(), inLoad(1, headId(0, 0)), {
        kind: "loaded",
        loaded: loaded(0, 1),
      });
      expect(moved.state).toEqual(inCommit(2));

      const newEpoch = step(rules(), inLoad(1, headId(0, 0)), {
        kind: "loaded",
        loaded: loaded(1, 0),
      });
      expect(newEpoch.state).toEqual(inCommit(2));
    });

    it("loaded, and the read revealed misuse: raises it in this round, having said loaded and nothing else", () => {
      expect(
        step(rules({ misuse: reused }), inLoad(2), { kind: "loaded", loaded: loaded(0, 1) }),
      ).toEqual({
        state: DONE,
        effect: { kind: "raise", round: 3, error: reused },
        said: [{ kind: "loaded", attempt: 3, epoch: 0, next: 1 }],
      });
    });

    it("loadFailed: another round after a wait, keeping the cause", () => {
      const cause = new Error("reset");
      expect(step(rules(), inLoad(1, headId(0, 0)), { kind: "loadFailed", cause })).toEqual({
        state: inLoad(2, headId(0, 0), cause),
        effect: { kind: "again", round: 3, backoff: true },
        said: [{ kind: "loadFailed", attempt: 2 }],
      });
    });

    it("deadline with nothing unresolved: unavailable after the rounds completed, with the last cause", () => {
      const cause = new Error("not sent");
      expect(step(rules(), inLoad(5, undefined, cause), { kind: "deadline" })).toEqual({
        state: DONE,
        effect: { kind: "fail", outcome: "unavailable", attempts: 5, cause },
        said: [{ kind: "settled", outcome: "unavailable", attempts: 5 }],
      });
    });

    it("deadline with a commit unresolved: settle with one more load, saying nothing yet", () => {
      expect(step(rules(), inLoad(5, headId(0, 2)), { kind: "deadline" })).toEqual({
        state: inSettle(5, headId(0, 2)),
        effect: { kind: "load", round: 5 },
        said: [],
      });
    });
  });

  describe("commit", () => {
    it("replied true: returns the planned result", () => {
      expect(step(rules(), inCommit(1), { kind: "replied", applied: true })).toEqual({
        state: DONE,
        effect: { kind: "return", result: ok },
        said: [{ kind: "commitReplied", attempt: 1, epoch: 0, applied: true }],
      });
    });

    it("replied false: the commit is unresolved, the cause is kept, and only an unfenced append waits", () => {
      const cause = new Error("earlier");
      expect(
        step(rules(), inCommit(1, undefined, cause), { kind: "replied", applied: false }),
      ).toEqual({
        state: inLoad(1, planned.ifHead, cause),
        effect: { kind: "again", round: 2, backoff: true },
        said: [{ kind: "commitReplied", attempt: 1, epoch: 0, applied: false }],
      });
      expect(
        step({ ...rules(), unfenced: false }, inCommit(1), { kind: "replied", applied: false })
          .effect,
      ).toEqual({ kind: "again", round: 2, backoff: false });
    });

    it("refused (certainly not sent): another round, nothing newly unresolved", () => {
      const cause = new Error("not sent");
      expect(step(rules(), inCommit(2, headId(0, 0)), { kind: "refused", cause })).toEqual({
        state: inLoad(2, headId(0, 0), cause),
        effect: { kind: "again", round: 3, backoff: true },
        said: [{ kind: "commitFailed", attempt: 2, epoch: 0, outcome: "unsent" }],
      });
    });

    it("unknown: the commit is unresolved on the head it was conditional on", () => {
      const cause = new Error("timed out");
      expect(step(rules(), inCommit(2), { kind: "unknown", cause })).toEqual({
        state: inLoad(2, planned.ifHead, cause),
        effect: { kind: "again", round: 3, backoff: true },
        said: [{ kind: "commitFailed", attempt: 2, epoch: 0, outcome: "unknown" }],
      });
    });
  });

  describe("settle", () => {
    it("loaded with a receipt: ok, by replay, saying the world the load saw", () => {
      expect(
        step(rules(), inSettle(5, headId(1, 0)), { kind: "loaded", loaded: loaded(1, 1, receipt) }),
      ).toEqual({
        state: DONE,
        effect: { kind: "return", result: { ...ok, replayed: true } },
        said: [{ kind: "settled", outcome: "ok", attempts: 5, epoch: 1, next: 1 }],
      });
    });

    it("loaded with a receipt that is not this append's: raises, having settled nothing", () => {
      expect(
        step(rules(undefined, { misuse: reused }), inSettle(5, headId(0, 0)), {
          kind: "loaded",
          loaded: loaded(0, 1, receipt),
        }),
      ).toEqual({ state: DONE, effect: { kind: "raise", round: 5, error: reused }, said: [] });
    });

    it("loaded without one, and the world moved: unavailable", () => {
      const cause = new Error("timed out");
      expect(
        step(rules(), inSettle(5, headId(0, 0), cause), { kind: "loaded", loaded: loaded(0, 1) }),
      ).toEqual({
        state: DONE,
        effect: { kind: "fail", outcome: "unavailable", attempts: 5, epoch: 0, cause },
        said: [{ kind: "settled", outcome: "unavailable", attempts: 5, epoch: 0, next: 1 }],
      });
    });

    it("loaded without one, same world: ambiguous", () => {
      const cause = new Error("timed out");
      expect(
        step(rules(), inSettle(5, headId(0, 0), cause), { kind: "loaded", loaded: loaded(0, 0) }),
      ).toEqual({
        state: DONE,
        effect: { kind: "fail", outcome: "ambiguous", attempts: 5, epoch: 0, cause },
        said: [{ kind: "settled", outcome: "ambiguous", attempts: 5, epoch: 0, next: 0 }],
      });
    });

    it("loadFailed: ambiguous, with that cause, having seen no world", () => {
      const cause = new Error("reset");
      expect(step(rules(), inSettle(5, headId(1, 0)), { kind: "loadFailed", cause })).toEqual({
        state: DONE,
        effect: { kind: "fail", outcome: "ambiguous", attempts: 5, epoch: 1, cause },
        said: [{ kind: "settled", outcome: "ambiguous", attempts: 5 }],
      });
    });
  });

  it("is total: every phase answers every input, or refuses it as a programming error", () => {
    const inputs: Input[] = [
      { kind: "loaded", loaded: loaded(0, 0) },
      { kind: "loadFailed", cause: null },
      { kind: "replied", applied: true },
      { kind: "refused", cause: null },
      { kind: "unknown", cause: null },
      { kind: "deadline" },
    ];
    const states: Machine[] = [inLoad(1), inCommit(1), inSettle(1, headId(0, 0)), DONE];
    const accepted: Record<Machine["phase"], Input["kind"][]> = {
      load: ["loaded", "loadFailed", "deadline"],
      commit: ["replied", "refused", "unknown"],
      settle: ["loaded", "loadFailed"],
      done: [],
    };
    for (const state of states) {
      for (const input of inputs) {
        const run = () => step(rules(), state, input);
        if (accepted[state.phase].includes(input.kind)) {
          expect(run().effect.kind).toBeDefined();
        } else {
          expect(run).toThrow(TypeError);
        }
      }
    }
  });
});
