import type { TimelineEntry } from "@agentick/spec";
import { describe, expect, it } from "vitest";

import { openExecutionsOf } from "../messages.js";
import { boundary, entry, tickEntry } from "./entries.js";

const wrote = (executionId: string): TimelineEntry => tickEntry(executionId, 1, []);

describe("the executions a timeline is still writing", () => {
  it("finds nothing in a timeline whose every run has ended", () => {
    const entries = [
      wrote("e:a"),
      boundary("e:a", "succeeded"),
      wrote("e:b"),
      boundary("e:b", "succeeded"),
    ];
    expect([...openExecutionsOf(entries)]).toEqual([]);
  });

  it("finds the run whose boundary has not landed yet", () => {
    const entries = [wrote("e:done"), boundary("e:done", "succeeded"), wrote("e:running")];
    expect([...openExecutionsOf(entries)]).toEqual(["e:running"]);
  });

  it("settles that same run the moment its boundary arrives", () => {
    const during = [wrote("e:x")];
    expect([...openExecutionsOf(during)]).toEqual(["e:x"]);
    expect([...openExecutionsOf([...during, boundary("e:x", "succeeded")])]).toEqual([]);
  });

  it("tracks several runs at once, and settles them one at a time", () => {
    const both = [wrote("e:1"), wrote("e:2")];
    expect(new Set(openExecutionsOf(both))).toEqual(new Set(["e:1", "e:2"]));
    expect([...openExecutionsOf([...both, boundary("e:1", "succeeded")])]).toEqual(["e:2"]);
  });

  it("closes a run that ended without writing anything", () => {
    expect([...openExecutionsOf([boundary("e:empty", "failed")])]).toEqual([]);
  });

  it("ignores entries that belong to no execution", () => {
    expect([...openExecutionsOf([entry({ role: "user", content: [] })])]).toEqual([]);
  });
});
