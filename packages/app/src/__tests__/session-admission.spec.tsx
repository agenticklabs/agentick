/**
 * Session admission — the bound on concurrent builds through the create and resume doors.
 *
 * A gateway restart reopened every connected client's conversation at once, and the process spent
 * itself rebuilding them until it could not answer a health check. Admission makes those builds
 * queue; these specs pin that the bound holds, that every queued build still completes, and that a
 * session built while a resume waited is answered rather than built twice.
 */

import React from "react";
import { describe, expect, it } from "vitest";

import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { InMemorySessionStore } from "@agentick/session";
import type { ExecutionTarget, SessionStore } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import {
  concurrencyLimit,
  type SessionAdmission,
  type SessionAdmissionRequest,
} from "../admission.js";
import { createApp } from "../react.js";

function PlainAgent() {
  return React.createElement(
    "section" as never,
    { id: "system", audience: "model" },
    "You are a helpful agent.",
  );
}

const target: ExecutionTarget = {
  kind: "language-model",
  provider: "mock",
  modelId: "mock-v1",
  capabilities: { supportsTools: true, supportsStreaming: true },
};

async function mkApp(store: SessionStore, admission?: SessionAdmission) {
  const journal = new MemoryJournal();
  const bus = new LocalEventBus();
  const inbox = new LocalInbox();
  const executor = new FakeLanguageModelExecutor(`adm-${Math.random()}`, journal, bus, inbox, {
    scripted: {
      result: {
        specVersion: "2026-05-08",
        output: [blocks.text("ok")],
        stopReason: "end",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    },
  });
  await executor.ready;
  return createApp(React.createElement(PlainAgent), {
    modelExecutor: executor,
    target,
    journal,
    bus,
    inbox,
    sessions: { store, ...(admission ? { admission } : {}) },
  });
}

/** A limit that records what it was asked and how many builds ever ran at once. */
function observed(limit: number) {
  const inner = concurrencyLimit(limit);
  const requests: SessionAdmissionRequest[] = [];
  let running = 0;
  let peak = 0;
  const admission: SessionAdmission = {
    acquire: async (request) => {
      requests.push(request);
      const release = await inner.acquire(request);
      running += 1;
      peak = Math.max(peak, running);
      return () => {
        running -= 1;
        release();
      };
    },
  };
  return { admission, requests, peak: () => peak };
}

describe("concurrencyLimit", () => {
  it("admits up to the limit, then one waiter per release, in arrival order", async () => {
    const limit = concurrencyLimit(2);
    const order: number[] = [];
    const releases = await Promise.all([
      limit.acquire({ door: "create" }),
      limit.acquire({ door: "create" }),
    ]);
    const queued = [3, 4, 5].map((n) =>
      limit.acquire({ door: "resume" }).then((release) => (order.push(n), release)),
    );
    await Promise.resolve();
    expect(order).toEqual([]);

    releases[0]!();
    releases[0]!(); // a second call of one release frees nothing more
    const third = await queued[0]!;
    expect(order).toEqual([3]);

    releases[1]!();
    third();
    await Promise.all(queued.slice(1));
    expect(order).toEqual([3, 4, 5]);
  });

  it("refuses a limit that is not a positive integer", () => {
    expect(() => concurrencyLimit(0)).toThrow(RangeError);
    expect(() => concurrencyLimit(1.5)).toThrow(RangeError);
  });
});

describe("the harness under admission", () => {
  it("resumes evicted sessions one at a time under a limit of one, and resumes them all", async () => {
    const store = new InMemorySessionStore();
    const { admission, requests, peak } = observed(1);
    const app = await mkApp(store, admission);
    const ids = ["a", "b", "c", "d"];
    for (const id of ids) {
      const session = await app.createSession({ sessionId: id });
      await (
        await session.send({ messages: [{ role: "user", content: "hello" }] })
      ).result;
      await app.evictSession(id);
    }
    requests.length = 0;

    const resumed = await Promise.all(ids.map((id) => app.resumeSession(id)));

    expect(resumed.map((session) => session?.id)).toEqual(ids);
    expect(peak()).toBe(1);
    expect(requests.map((request) => request.door)).toEqual([
      "resume",
      "resume",
      "resume",
      "resume",
    ]);
    await app.closeApp();
  });

  it("gates new sessions on the create door, and passes a live one straight through", async () => {
    const store = new InMemorySessionStore();
    const { admission, requests } = observed(1);
    const app = await mkApp(store, admission);

    await Promise.all([
      app.createSession({ sessionId: "x" }),
      app.createSession({ sessionId: "y" }),
    ]);
    expect(requests).toEqual([
      { sessionId: "x", door: "create" },
      { sessionId: "y", door: "create" },
    ]);

    await app.createSession({ sessionId: "x" });
    expect(requests).toHaveLength(2);
    await app.closeApp();
  });

  it("two resumes of one session take one slot", async () => {
    const store = new InMemorySessionStore();
    const { admission, requests } = observed(1);
    const app = await mkApp(store, admission);
    const seeded = await app.createSession({ sessionId: "one" });
    await (
      await seeded.send({ messages: [{ role: "user", content: "hello" }] })
    ).result;
    await app.evictSession("one");
    requests.length = 0;

    const [first, second] = await Promise.all([app.resumeSession("one"), app.resumeSession("one")]);

    expect(first).toBe(second);
    expect(requests).toEqual([{ sessionId: "one", door: "resume" }]);
    await app.closeApp();
  });

  it("frees the slot when a build fails, so the next build is not stranded", async () => {
    const store = new InMemorySessionStore();
    const { admission } = observed(1);
    const app = await mkApp(store, admission);
    const harness = app as unknown as {
      rebuildFromRecord: (...args: unknown[]) => Promise<unknown>;
    };
    const seeded = await app.createSession({ sessionId: "broken" });
    await (
      await seeded.send({ messages: [{ role: "user", content: "hello" }] })
    ).result;
    await app.evictSession("broken");

    const rebuild = harness.rebuildFromRecord;
    harness.rebuildFromRecord = () => Promise.reject(new Error("store unreachable"));
    await expect(app.resumeSession("broken")).rejects.toThrow("store unreachable");
    harness.rebuildFromRecord = rebuild;

    const next = await Promise.race([
      app.createSession({ sessionId: "after" }).then((session) => session.id),
      new Promise((resolve) => setTimeout(() => resolve("stranded"), 2_000)),
    ]);
    expect(next).toBe("after");
    await app.closeApp();
  });

  it("never gates a spawn, so a parent holding the last slot can still build its child", async () => {
    const store = new InMemorySessionStore();
    const requests: SessionAdmissionRequest[] = [];
    let held = false;
    // One slot, and once it is taken nothing is ever admitted again: a gated spawn would hang.
    const gate: SessionAdmission = {
      acquire: (request) => {
        requests.push(request);
        if (held) return new Promise(() => undefined);
        held = true;
        return Promise.resolve(() => undefined);
      },
    };
    const app = await mkApp(store, gate);
    const parent = await app.createSession({ sessionId: "parent" });

    const child = await Promise.race([
      parent.spawn({ agent: React.createElement(PlainAgent), sessionId: "child" }),
      new Promise((resolve) => setTimeout(() => resolve("gated"), 2_000)),
    ]);

    expect(child).toBe(app.getSession("child"));
    expect(requests).toEqual([{ sessionId: "parent", door: "create" }]);
    await app.closeApp();
  });

  it("answers a resume with the session another door built while it waited", async () => {
    const store = new InMemorySessionStore();
    let openResume: (() => void) | undefined;
    // Only the resume door waits, so the create door can build the same session behind it.
    const gate: SessionAdmission = {
      acquire: (request) =>
        request.door === "resume"
          ? new Promise((resolve) => (openResume = () => resolve(() => undefined)))
          : Promise.resolve(() => undefined),
    };
    const app = await mkApp(store, gate);
    const seeded = await app.createSession({ sessionId: "s" });
    await (
      await seeded.send({ messages: [{ role: "user", content: "hello" }] })
    ).result;
    await app.evictSession("s");

    const waiting = app.resumeSession("s");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const built = await app.createSession({ sessionId: "s" });
    openResume!();

    expect(await waiting).toBe(built);
    await app.closeApp();
  });
});
