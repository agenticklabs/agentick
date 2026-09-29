import { describe, expect, it } from "vitest";
import {
  SessionNotFoundError,
  type ClientReadiness,
  type EventFrame,
  type SubscriptionStream,
  type TimelineEntry,
  type WireMethod,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";

import type { TimelineHistoryInput, TimelineHistoryPage } from "../../wire-augment.js";
import { timelineHandle } from "../timeline-handle.js";
import { mergeTimelineEntries } from "../timeline-view.js";

const entry = (id: string, text = id): TimelineEntry => ({
  kind: "message",
  message: { id, role: "user", content: [blocks.text(text)], ts: 0 },
});

const boundary = (executionId: string): TimelineEntry => ({
  kind: "boundary",
  ts: 0,
  boundary: { executionId, outcome: "succeeded" },
});

const ids = (window: readonly TimelineEntry[]): string[] =>
  window.map((e) => (e.kind === "message" ? e.message.id : `boundary:${e.boundary.executionId}`));

const tagged = (entries: readonly TimelineEntry[], firstSeq = 0) =>
  entries.map((e, i) => ({ seq: firstSeq + i, entry: e }));

function fakeServer(history: (input: TimelineHistoryInput) => Promise<TimelineHistoryPage>) {
  const queue: EventFrame[] = [];
  const waiters: ((r: IteratorResult<EventFrame>) => void)[] = [];
  let resolveOpened!: () => void;
  const opened = new Promise<void>((resolve) => (resolveOpened = resolve));
  const readinessListeners = new Set<(r: ClientReadiness) => void>();
  const calls: TimelineHistoryInput[] = [];
  const stream: SubscriptionStream = {
    subscriptionId: "sub",
    opened,
    [Symbol.asyncIterator]: () => ({
      next: () =>
        queue.length > 0
          ? Promise.resolve({ value: queue.shift()!, done: false })
          : new Promise((resolve) => waiters.push(resolve)),
    }),
    async close() {},
  };
  const client = {
    readiness: "ready" as ClientReadiness,
    onReadinessChange(handler: (r: ClientReadiness) => void) {
      readinessListeners.add(handler);
      return () => readinessListeners.delete(handler);
    },
    transport: {
      subscribe: () => stream,
      async request(_method: WireMethod, params: unknown): Promise<unknown> {
        const { sessionId: _sessionId, ...input } = params as TimelineHistoryInput & {
          sessionId: string;
        };
        calls.push(input);
        return history(input);
      },
    },
  };
  return {
    client,
    calls,
    open: () => resolveOpened(),
    push(entries: readonly TimelineEntry[]) {
      const frame = { envelope: { payload: { entries } } } as unknown as EventFrame;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: frame, done: false });
      else queue.push(frame);
    },
    readiness(next: ClientReadiness) {
      for (const listener of readinessListeners) listener(next);
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("timeline window keyed merge", () => {
  it("live append of a key already in the window replaces in place", async () => {
    const server = fakeServer(async () => ({ entries: [] }));
    const handle = timelineHandle(server.client, "s1", { hydrate: false });
    handle.seed([entry("a"), entry("b"), entry("c")]);
    server.push([entry("b", "edited"), entry("d")]);
    await waitFor(() => handle.list().length === 4);
    expect(ids(handle.list())).toEqual(["a", "b", "c", "d"]);
    const b = handle.get("b");
    expect(b?.kind === "message" && b.message.content[0]).toMatchObject({ text: "edited" });
  });

  it("a boundary is keyed by its execution", () => {
    const merged = mergeTimelineEntries([boundary("e1"), entry("a")], [boundary("e1")], "tail");
    expect(ids(merged)).toEqual(["boundary:e1", "a"]);
  });

  it("a merge that changes nothing keeps the same array", () => {
    const window = [entry("a")];
    expect(mergeTimelineEntries(window, [window[0]!], "head")).toBe(window);
  });

  it("a loadOlder page overlapping the live tail yields each id once", async () => {
    const server = fakeServer(async () => ({
      entries: tagged([entry("x"), entry("y"), entry("z")]),
    }));
    const handle = timelineHandle(server.client, "s1", { hydrate: false });
    server.push([entry("y"), entry("z")]);
    await waitFor(() => handle.list().length === 2);
    await handle.loadOlder(3);
    expect(ids(handle.list())).toEqual(["x", "y", "z"]);
  });

  it("a failed history page leaves done unchanged", async () => {
    let fail = false;
    const server = fakeServer(async () => {
      if (fail) throw new Error("boom");
      return { entries: tagged([entry("b")], 5), nextToSeq: 4 };
    });
    const handle = timelineHandle(server.client, "s1", { hydrate: false });
    expect((await handle.loadOlder(1)).done).toBe(false);
    fail = true;
    await expect(handle.loadOlder(1)).rejects.toThrow("boom");
    fail = false;
    await handle.loadOlder(1);
    expect(server.calls.at(-1)).toEqual({ toSeq: 4, limit: 1 });
  });
});

describe("timeline self-hydration", () => {
  it("hydration subscribes before reading history and dedups the overlap", async () => {
    const server = fakeServer(async () => ({
      entries: tagged([entry("a"), entry("b"), entry("c")]),
    }));
    const handle = timelineHandle(server.client, "s1", { hydrate: 3 });
    handle.subscribe(() => undefined);
    expect(handle.hydration.status).toBe("loading");
    await settle();
    expect(server.calls).toEqual([]);
    server.push([entry("c"), entry("d")]);
    await waitFor(() => handle.list().length === 2);
    server.open();
    await waitFor(() => handle.hydration.status === "live");
    expect(server.calls).toEqual([{ limit: 3 }]);
    expect(ids(handle.list())).toEqual(["a", "b", "c", "d"]);
  });

  it("hydration goes live on an empty session", async () => {
    const server = fakeServer(async () => {
      throw new SessionNotFoundError({ sessionId: "s1" });
    });
    server.open();
    const handle = timelineHandle(server.client, "s1");
    let notified = 0;
    handle.subscribe(() => notified++);
    await waitFor(() => handle.hydration.status === "live");
    expect(handle.list()).toEqual([]);
    expect(notified).toBeGreaterThan(0);
    expect(server.calls).toEqual([{ limit: 50 }]);
  });

  it("denied history marks hydration failed and the live tail still folds", async () => {
    const denied = new Error("timeline:history not granted");
    const server = fakeServer(async () => {
      throw denied;
    });
    server.open();
    const handle = timelineHandle(server.client, "s1");
    handle.subscribe(() => undefined);
    await waitFor(() => handle.hydration.status === "failed");
    expect(handle.hydration.error).toBe(denied);
    server.push([entry("live")]);
    await waitFor(() => handle.list().length === 1);
  });

  it("after reconnect the handle re-reads until overlap and fills the gap", async () => {
    const log = [entry("a"), entry("b")];
    const server = fakeServer(async ({ toSeq, limit = 50 }) => {
      const end = toSeq === undefined ? log.length : toSeq + 1;
      const start = Math.max(0, end - limit);
      return {
        entries: tagged(log.slice(start, end), start),
        ...(start > 0 ? { nextToSeq: start - 1 } : {}),
      };
    });
    server.open();
    const handle = timelineHandle(server.client, "s1", { hydrate: 2 });
    handle.subscribe(() => undefined);
    await waitFor(() => handle.hydration.status === "live");
    expect(ids(handle.list())).toEqual(["a", "b"]);

    server.readiness("handshaking");
    log.push(entry("c"), entry("d"), entry("e"));
    server.readiness("ready");
    await waitFor(() => handle.list().length === 5);
    expect(ids(handle.list())).toEqual(["a", "b", "c", "d", "e"]);
    expect(server.calls.slice(1)).toEqual([{ limit: 2 }, { toSeq: 2, limit: 2 }]);
  });
});
