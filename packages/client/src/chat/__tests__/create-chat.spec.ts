import type {
  SessionHandle,
  SessionStatus,
  SessionStatusFrame,
  TimelineEntry,
} from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { animationFrame, createChat } from "../create-chat.js";

const userEntry = (id: string, text: string): TimelineEntry => ({
  kind: "message",
  message: { id, role: "user", content: [blocks.text(text)], ts: 0 },
});

/** A session handle double: the four sub-handles the store reads, driven by the test. */
function fakeSession(options: { loadOlder?: () => Promise<{ entries: []; done: boolean }> } = {}) {
  let entries: readonly TimelineEntry[] = [];
  let status: SessionStatus | undefined = "idle";
  const timelineListeners = new Set<() => void>();
  const statusListeners = new Set<() => void>();
  const frameListeners = new Set<(frame: SessionStatusFrame) => void>();
  const subscriptions = { timeline: 0 };
  const aborts: string[] = [];
  const handle = {
    id: "session:fake",
    send: () => {
      throw new Error("not scripted");
    },
    abort: async (reason: string, opts?: { executionId?: string }) => {
      aborts.push(`${reason}:${opts?.executionId}`);
    },
    timeline: {
      list: () => entries,
      subscribe: (listener: () => void) => {
        subscriptions.timeline += 1;
        timelineListeners.add(listener);
        return () => timelineListeners.delete(listener);
      },
      hydration: { status: "live" },
      done: false,
      loadOlder: options.loadOlder ?? (async () => ({ entries: [], done: true })),
    },
    status: {
      get: () => status,
      subscribe: (listener: () => void) => {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
      onChange: (listener: (frame: SessionStatusFrame) => void) => {
        frameListeners.add(listener);
        return () => frameListeners.delete(listener);
      },
    },
    elicitations: { list: () => [], subscribe: () => () => undefined },
    clientToolCalls: { list: () => [], subscribe: () => () => undefined },
  };
  return {
    session: handle as unknown as SessionHandle,
    subscriptions,
    aborts,
    append(entry: TimelineEntry) {
      entries = [...entries, entry];
      for (const listener of [...timelineListeners]) listener();
    },
    setStatus(next: SessionStatus, executionId?: string) {
      status = next;
      for (const listener of [...frameListeners]) {
        listener({ sessionId: handle.id, status: next, ...(executionId ? { executionId } : {}) });
      }
      for (const listener of [...statusListeners]) listener();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createChat store", () => {
  it("construction opens nothing; mount-unmount-mount opens one subscription", async () => {
    const fake = fakeSession();
    const chat = createChat(fake.session);
    await Promise.resolve();
    expect(fake.subscriptions.timeline).toBe(0);

    const off = chat.subscribe(() => undefined);
    await waitFor(() => fake.subscriptions.timeline === 1, { description: "first subscribe" });
    off();
    const again = chat.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fake.subscriptions.timeline).toBe(1);
    again();
    chat.release();
  });

  it("resolves one store per source and session, released by reference count", () => {
    const fake = fakeSession();
    const first = createChat(fake.session);
    const second = createChat(fake.session);
    expect(second).toBe(first);
    first.release();
    expect(createChat(fake.session)).toBe(first);
    first.release();
    first.release();
    const fresh = createChat(fake.session);
    expect(fresh).not.toBe(first);
    fresh.release();
  });

  it("snapshot is referentially stable between notifications and unchanged messages keep identity", async () => {
    const fake = fakeSession();
    const chat = createChat(fake.session);
    let notified = 0;
    chat.subscribe(() => (notified += 1));
    fake.append(userEntry("m1", "one"));
    await waitFor(() => chat.snapshot().messages.length === 1, { description: "first entry" });
    const before = chat.snapshot();
    expect(chat.snapshot()).toBe(before);

    fake.append(userEntry("m2", "two"));
    await waitFor(() => chat.snapshot().messages.length === 2, { description: "second entry" });
    const after = chat.snapshot();
    expect(after).not.toBe(before);
    expect(after.messages[0]).toBe(before.messages[0]);
    const count = notified;
    fake.setStatus("idle");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notified).toBe(count);
    chat.release();
  });

  it("the animationFrame schedule delivers one notification per frame for 50 deltas", async () => {
    const frames: (() => void)[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    const fake = fakeSession();
    const chat = createChat(fake.session, { schedule: animationFrame, pageSize: 50 });
    let notified = 0;
    chat.subscribe(() => (notified += 1));
    await waitFor(() => fake.subscriptions.timeline === 1, { description: "subscribed" });
    frames.splice(0).forEach((frame) => frame());
    notified = 0;

    for (let index = 0; index < 50; index += 1) fake.append(userEntry(`m${index}`, `${index}`));
    expect(frames).toHaveLength(1);
    frames.splice(0).forEach((frame) => frame());
    expect(notified).toBe(1);
    expect(chat.snapshot().messages).toHaveLength(50);
    chat.release();
  });

  it("a failed first page reports failed, leaves done unset, and a retry places it", async () => {
    let fail = true;
    const fake = fakeSession({
      loadOlder: () =>
        fail ? Promise.reject(new Error("denied")) : Promise.resolve({ entries: [], done: true }),
    });
    const chat = createChat(fake.session);
    chat.subscribe(() => undefined);
    await waitFor(() => chat.snapshot().error?.kind === "history", {
      description: "history error",
    });
    expect(chat.snapshot().history).toEqual({
      status: "failed",
      done: false,
      loadingOlder: false,
      anchor: undefined,
    });

    fail = false;
    await chat.loadOlder();
    await waitFor(() => chat.snapshot().history.status === "live", { description: "placed" });
    expect(chat.snapshot().history.done).toBe(true);
    expect(chat.snapshot().error).toBeUndefined();
    chat.release();
  });

  it("status follows the session: awaiting-input, streaming, ready", async () => {
    const fake = fakeSession();
    const chat = createChat(fake.session);
    chat.subscribe(() => undefined);
    await waitFor(() => chat.snapshot().status === "ready", { description: "ready" });
    fake.setStatus("running", "exec-1");
    await waitFor(() => chat.snapshot().status === "streaming", { description: "streaming" });
    fake.setStatus("input_required", "exec-1");
    await waitFor(() => chat.snapshot().status === "awaiting-input", { description: "asking" });
    fake.setStatus("idle");
    await waitFor(() => chat.snapshot().status === "ready", { description: "ready again" });
    chat.release();
  });

  it("stop with no local run aborts the session's running execution", async () => {
    const fake = fakeSession();
    const chat = createChat(fake.session);
    chat.subscribe(() => undefined);
    await waitFor(() => fake.subscriptions.timeline === 1, { description: "subscribed" });
    await chat.stop();
    expect(fake.aborts).toEqual([]);
    fake.setStatus("running", "exec-other-tab");
    await chat.stop();
    expect(fake.aborts).toEqual(["stopped:exec-other-tab"]);
    chat.release();
  });
});
