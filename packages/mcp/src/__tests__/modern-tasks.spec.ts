/**
 * Following a 2026-07-28 task: polling until it settles, answering what it asks for,
 * and stopping — with the task cancelled on the server — when the caller gives up.
 */

import { describe, expect, it, vi } from "vitest";
import type { DetailedTask } from "@modelcontextprotocol/client/ext/tasks";

import { settleTask, type FulfilInput, type TaskFollower } from "../client/modern-tasks.js";

const at = "2026-12-18T00:00:00.000Z";
const working: DetailedTask = {
  taskId: "t1",
  status: "working",
  createdAt: at,
  lastUpdatedAt: at,
  ttlMs: null,
  pollIntervalMs: 60_000,
};
const asking: DetailedTask = {
  ...working,
  status: "input_required",
  inputRequests: {
    name: { method: "elicitation/create", params: { message: "Who?", requestedSchema: {} } },
  },
};
const completed: DetailedTask = {
  ...working,
  status: "completed",
  result: { content: [{ type: "text", text: "done" }] },
};

function follower(snapshots: readonly DetailedTask[]) {
  let next = 0;
  return {
    get: vi.fn(async () => snapshots[Math.min(next++, snapshots.length - 1)]!),
    update: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
  } satisfies TaskFollower;
}

const never: FulfilInput = () => new Promise(() => undefined);

describe("following a 2026-07-28 task", () => {
  it("returns the result of the snapshot it settles on", async () => {
    const tasks = follower([working, completed]);
    vi.useFakeTimers();
    try {
      const settled = settleTask(tasks, "t1", never, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(settled).resolves.toEqual({ content: [{ type: "text", text: "done" }] });
    } finally {
      vi.useRealTimers();
    }
    expect(tasks.cancel).not.toHaveBeenCalled();
  });

  it("stops polling a working task the moment the caller gives up, and cancels it", async () => {
    const tasks = follower([working]);
    const controller = new AbortController();
    const settled = settleTask(tasks, "t1", never, controller.signal);
    await vi.waitFor(() => expect(tasks.get).toHaveBeenCalledTimes(1));

    controller.abort(new Error("caller gave up"));

    await expect(settled).rejects.toThrow("caller gave up");
    expect(tasks.get).toHaveBeenCalledTimes(1);
    expect(tasks.cancel).toHaveBeenCalledWith("t1");
  });

  it("aborts an answer in flight for the task's input request", async () => {
    const tasks = follower([asking]);
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const fulfil: FulfilInput = (_request, signal) => {
      seen = signal;
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    };
    const settled = settleTask(tasks, "t1", fulfil, controller.signal);
    await vi.waitFor(() => expect(seen).toBeDefined());

    controller.abort(new Error("caller gave up"));

    await expect(settled).rejects.toThrow("caller gave up");
    expect(seen?.aborted).toBe(true);
    expect(tasks.update).not.toHaveBeenCalled();
    expect(tasks.cancel).toHaveBeenCalledWith("t1");
  });
});
