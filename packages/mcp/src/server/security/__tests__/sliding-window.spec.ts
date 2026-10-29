/**
 * `slidingWindowLimiter` — weighted admission. The unweighted baseline
 * (max within window, retryAfterMs on rejection) is pinned in
 * `pipeline.spec.ts`; this file pins the `cost` option.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpRequestContext } from "@agentick/spec";

import { slidingWindowLimiter } from "../index.js";
import type { OperationInfo } from "../index.js";

const CHEAP: OperationInfo = { type: "tool_call", name: "cheap" };
const HEAVY: OperationInfo = { type: "tool_call", name: "heavy" };
const PING: OperationInfo = { type: "ping" };

function ctx(): McpRequestContext {
  return { mcp: { user: { id: "u" }, connectionId: "c" } } as unknown as McpRequestContext;
}

const cost = (_: McpRequestContext, op: OperationInfo): number =>
  op.type === "ping" ? 0 : op.name === "heavy" ? 3 : 1;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("slidingWindowLimiter — cost", () => {
  it("a heavy operation spends several points of the window", async () => {
    const stage = slidingWindowLimiter({ windowMs: 1_000, max: 4, cost });
    expect(await stage(ctx(), HEAVY)).toEqual({ allowed: true });
    expect(await stage(ctx(), CHEAP)).toEqual({ allowed: true });
    expect((await stage(ctx(), CHEAP)).allowed).toBe(false);
  });

  it("retryAfterMs waits for enough points, not just the oldest one", async () => {
    const stage = slidingWindowLimiter({ windowMs: 1_000, max: 3, cost });
    await stage(ctx(), CHEAP);
    vi.advanceTimersByTime(400);
    await stage(ctx(), CHEAP);
    vi.advanceTimersByTime(400);
    await stage(ctx(), CHEAP);
    // 3 points held at t=0, t=400, t=800. A 3-point request needs ALL of them
    // gone: the t=800 entry expires at t=1800, i.e. 1000ms from now (t=800).
    expect(await stage(ctx(), HEAVY)).toEqual({ allowed: false, retryAfterMs: 1_000 });
    // A 1-point request only needs the t=0 entry gone: 200ms from now.
    expect(await stage(ctx(), CHEAP)).toEqual({ allowed: false, retryAfterMs: 200 });
  });

  it("an operation costlier than the whole window is rejected without a retry hint", async () => {
    const stage = slidingWindowLimiter({ windowMs: 1_000, max: 2, cost });
    expect(await stage(ctx(), HEAVY)).toEqual({ allowed: false });
  });

  it("a zero-cost operation is admitted even when the window is full", async () => {
    const stage = slidingWindowLimiter({ windowMs: 1_000, max: 1, cost });
    await stage(ctx(), CHEAP);
    expect((await stage(ctx(), CHEAP)).allowed).toBe(false);
    expect(await stage(ctx(), PING)).toEqual({ allowed: true });
    expect(await stage(ctx(), PING)).toEqual({ allowed: true });
  });
});
