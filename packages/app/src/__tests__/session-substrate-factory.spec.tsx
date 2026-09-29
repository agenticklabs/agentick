/**
 * Phase 3 verification — `CreateSessionInput.{bus,inbox,journal}` and
 * `SessionHarnessOptions.{bus,inbox,journal}` accept instance|factory.
 * Per-session substrate is constructed against a `SessionSubstrateParent`
 * shell that exposes the APP's substrate as the default upstream.
 *
 * Multi-tenant adopters now wrap the app's bus per-session with no
 * framework awareness of "tenant" — adopter routing flows through
 * `metadata`. ADR 31.
 */

import React from "react";
import { Effect, Stream, Chunk } from "effect";
import { describe, expect, it } from "vitest";

import type { ElicitationHarness, ElicitationSnapshotFrame } from "@agentick/elicitation";
import { FakeLanguageModelExecutor } from "@agentick/model-executor";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import type {
  AppSubstrate,
  ContentBlock,
  EventBus,
  EventBusFactory,
  ExecutionTarget,
  MessageInbox,
  OperationJournal,
  ProtocolEvent,
  SessionExtension,
  SessionFromInput,
  SessionHarnessProtocol,
  ToolDeclaration,
} from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { waitFor } from "@agentick/utils/testing";

import { createApp } from "../react.js";

function MinimalAgent() {
  return React.createElement("message" as never, { role: "user" }, "ping");
}

function mkExecutor(): FakeLanguageModelExecutor {
  return new FakeLanguageModelExecutor(
    "phase3-test-exec",
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    {
      scripted: [
        {
          result: {
            specVersion: "2026-05-08",
            output: [blocks.text("pong")],
            stopReason: "end",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        },
      ],
    },
  );
}

function mkTarget(): ExecutionTarget {
  return {
    kind: "language-model",
    provider: "mock",
    modelId: "mock-v1",
    capabilities: { supportsTools: false, supportsStreaming: false },
  };
}

describe("createSession substrate slots — default (inherit app substrate)", () => {
  it("session uses the app's substrate when no overrides are passed", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    const session = await app.createSession();
    // session.bus is the same instance as app.bus.
    expect((session as unknown as { bus: EventBus }).bus).toBe(
      (app as unknown as { bus: EventBus }).bus,
    );
    expect((session as unknown as { inbox: MessageInbox }).inbox).toBe(
      (app as unknown as { inbox: MessageInbox }).inbox,
    );
    await app.closeApp();
  });
});

describe("createSession substrate slots — factory at session level", () => {
  it("factory called with a session shell whose .bus is the app's bus", async () => {
    const seenParents: Array<{ id: string; appBus: EventBus | undefined }> = [];
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    const session = await app.createSession({
      bus: (parent) => {
        seenParents.push({ id: parent.id, appBus: parent.bus });
        return new LocalEventBus();
      },
    });
    expect(seenParents).toHaveLength(1);
    expect(seenParents[0]!.id).toMatch(/^session:/);
    // Parent shell's `.bus` is the APP'S bus — what factories wrap to
    // get fan-in to the app level.
    expect(seenParents[0]!.appBus).toBe((app as unknown as { bus: EventBus }).bus);
    void session;
    await app.closeApp();
  });

  it("LocalEventBus.factory() at session slot fans in to app bus by default", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    const session = await app.createSession({
      bus: LocalEventBus.factory(),
    });

    // Subscribe to APP bus, capture envelopes.
    const appEventsFiber = Effect.runFork(
      Stream.runCollect(Stream.take((app as unknown as { bus: EventBus }).bus.subscribe({}), 1)),
    );
    await new Promise((r) => setImmediate(r));

    // Publish on the SESSION bus.
    const sessionBus = (session as unknown as { bus: EventBus }).bus;
    await Effect.runPromise(
      sessionBus.append({
        id: "ev_test",
        surface: "session",
        phase: "delta",
        name: "test:event",
        timestamp: Date.now(),
        scope: {},
      } as ProtocolEvent),
    );

    // App-level subscriber sees the session's publish (fan-in).
    const collected = await Effect.runPromise(Effect.fromFiber(appEventsFiber));
    expect(Chunk.toReadonlyArray(collected).length).toBe(1);

    await app.closeApp();
  });

  it("session-local subscribers see ONLY session events (isolated reads)", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    const session = await app.createSession({
      bus: LocalEventBus.factory(),
    });
    const sessionBus = (session as unknown as { bus: EventBus }).bus;
    const appBus = (app as unknown as { bus: EventBus }).bus;

    // Subscribe at SESSION level.
    const sessionSeen: ProtocolEvent[] = [];
    const sessionFiber = Effect.runFork(
      Stream.runForEach(sessionBus.subscribe({ name: { exact: "test:from-app" } }), (e) =>
        Effect.sync(() => {
          sessionSeen.push(e);
        }),
      ),
    );
    await new Promise((r) => setImmediate(r));

    // Publish on the APP bus — should NOT be seen by session subscriber.
    await Effect.runPromise(
      appBus.append({
        id: "ev_from_app",
        surface: "session",
        phase: "delta",
        name: "test:from-app",
        timestamp: Date.now(),
        scope: {},
      } as ProtocolEvent),
    );
    await new Promise((r) => setImmediate(r));

    expect(sessionSeen).toHaveLength(0);
    void sessionFiber;
    await app.closeApp();
  });

  it("metadata flows through to substrate factory via parent.metadata", async () => {
    let factorySawTenant = "";
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    await app.createSession({
      metadata: { tenant: "acme-corp" },
      bus: (parent) => {
        factorySawTenant = (parent.metadata["tenant"] as string) ?? "";
        return new LocalEventBus({ parent: parent.bus });
      },
    });
    expect(factorySawTenant).toBe("acme-corp");
    await app.closeApp();
  });

  it("multi-tenant: two sessions get their own per-tenant bus, app sees both via fan-in", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    const tenantFactory: EventBusFactory<{
      bus: EventBus;
      onClose(h: () => void | Promise<void>): void;
      metadata: Readonly<Record<string, unknown>>;
    }> = (parent) => new LocalEventBus({ parent: parent.bus });

    const sessionA = await app.createSession({
      metadata: { tenant: "tenant-a" },
      bus: tenantFactory,
    });
    const sessionB = await app.createSession({
      metadata: { tenant: "tenant-b" },
      bus: tenantFactory,
    });

    const busA = (sessionA as unknown as { bus: EventBus }).bus;
    const busB = (sessionB as unknown as { bus: EventBus }).bus;
    const appBus = (app as unknown as { bus: EventBus }).bus;

    // Each tenant bus is a distinct instance (per-session construction).
    expect(busA).not.toBe(busB);
    expect(busA).not.toBe(appBus);
    expect(busB).not.toBe(appBus);

    // App-level subscriber sees events from BOTH tenants (fan-in).
    const appSeen: string[] = [];
    const appFiber = Effect.runFork(
      Stream.runForEach(appBus.subscribe({ name: { exact: "tenant:event" } }), (e) =>
        Effect.sync(() => {
          appSeen.push(String((e.scope as { tenant?: string }).tenant ?? "?"));
        }),
      ),
    );
    await new Promise((r) => setImmediate(r));

    const mkEv = (tenant: string): ProtocolEvent =>
      ({
        id: `ev_${tenant}`,
        surface: "session",
        phase: "delta",
        name: "tenant:event",
        timestamp: Date.now(),
        scope: { tenant },
      }) as ProtocolEvent;

    await Effect.runPromise(busA.append(mkEv("tenant-a")));
    await Effect.runPromise(busB.append(mkEv("tenant-b")));
    await new Promise((r) => setImmediate(r));

    expect(appSeen.sort()).toEqual(["tenant-a", "tenant-b"]);
    void appFiber;
    await app.closeApp();
  });

  it("factory-registered onClose fires when session.end() runs", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    let tenantBusClosed = false;
    const session = await app.createSession({
      bus: (parent) => {
        const bus = new LocalEventBus({ parent: parent.bus });
        parent.onClose(() => {
          tenantBusClosed = true;
          bus.close();
        });
        return bus;
      },
    });
    expect(tenantBusClosed).toBe(false);
    await session.end();
    expect(tenantBusClosed).toBe(true);
    await app.closeApp();
  });
});

describe("createSession close-op semantics (ADR 31 Option G)", () => {
  it("session.end() runs cleanly even when a factory closes the per-session journal", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    // Per-session journal that fans in to the app journal. The factory
    // registers onClose to close the journal — this would crash if
    // session:command:close wrote a terminal envelope to the journal
    // after close runs. The policy override ("bus-only" for the close
    // op) prevents that.
    const session = await app.createSession({
      journal: MemoryJournal.factory({ capacity: 50 }),
    });

    // No throw — close runs cleanly.
    await session.end();

    // The per-session journal is shut down.
    const sessionJournal = (session as unknown as { journal: { closed: boolean } }).journal;
    expect(sessionJournal.closed).toBe(true);
    // App journal stays alive (different instance).
    const appJournal = (app as unknown as { journal: { closed: boolean } }).journal;
    expect(appJournal.closed).toBe(false);

    await app.closeApp();
  });
});

describe("createSession input — new fields from ADR 31 Phase 3", () => {
  it("root override changes the agent for this session", async () => {
    const OtherAgent = () => React.createElement("message" as never, { role: "user" }, "alt");
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    // We can't trivially observe which JSX renders without exercising
    // the model, but createSession should not reject — the root
    // override field is accepted at the API.
    const session = await app.createSession({
      root: React.createElement(OtherAgent),
    });
    expect(session).toBeDefined();
    await app.closeApp();
  });

  it("initialState seeds the session's state handle", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    const session = await app.createSession({
      initialState: { adopterKey: "adopterValue" },
    });
    // SessionHarness exposes the state handle via `session.state`.
    const state = (session as unknown as { state: { get(k: string): unknown } }).state;
    expect(state.get("adopterKey")).toBe("adopterValue");
    await app.closeApp();
  });

  it("the from bag is threaded into the session when supplied (ADR 100)", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    await app.createSession({ sessionId: "source-xyz" });
    const from: SessionFromInput = { sessionId: "source-xyz", inherited: true, anchored: false };
    const session = await app.createSession({ sessionId: "branched", eager: true, from });
    const record = await app.getSessionRecord("branched");
    expect(record?.from?.sessionId).toBe("source-xyz");
    expect(record?.from?.inherited).toBe(true);
    expect(record?.from?.anchored).toBe(false);
    // The door resolved the anchor's position: a source with nothing to anchor
    // on records `seq: -1` and no `entryId` (ADR 100 — the empty prefix).
    expect(record?.from?.seq).toBe(-1);
    expect(record?.from?.entryId).toBeUndefined();
    // The durable branch edge mints no LIVE subordination: a fork is not a
    // spawned child, so the host door leaves the parent edge alone.
    expect((session as unknown as { parentSessionId?: string }).parentSessionId).toBeUndefined();
    await app.closeApp();
  });

  it("a VERB-door branch registers as an ordinary session — no live parent edge (ADR 100 ruling 5)", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    await app.createSession({ sessionId: "source-xyz" });

    // What `session.fork()` / `session.reply()` hand the door: a branch edge and
    // NO parent edge. The absence is the whole shape — the door reads it as an
    // ordinary top-level session rather than a subordinate child.
    const branch = await app.createChildSession({
      agent: React.createElement(MinimalAgent),
      sessionId: "branch-verb",
      from: { sessionId: "source-xyz", inherited: true, anchored: false },
    });

    expect((branch as unknown as { parentSessionId?: string }).parentSessionId).toBeUndefined();
    expect(app.getSession("branch-verb")?.id).toBe("branch-verb");
    await app.closeApp();
  });

  it("subordination keys on the DISPOSITION — a visible child gets no parent edge even if one is passed", async () => {
    // ADR 100 ruling 5's consistency rule: ownership follows `internal`, not
    // the verb and not the field. The door enforces it rather than trusting the
    // caller, so no principal-facing session can be handed into somebody else's
    // teardown cascade by supplying a parent id.
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    await app.createSession({ sessionId: "src" });

    const visible = await app.createChildSession({
      agent: React.createElement(MinimalAgent),
      parentSessionId: "src",
      spawnPath: ["src"],
      sessionId: "visible-child",
      from: { sessionId: "src", inherited: true, anchored: false },
    });

    expect((visible as unknown as { parentSessionId?: string }).parentSessionId).toBeUndefined();
    expect(app.sessionTree("src")).not.toContain("visible-child");
    expect(app.sessionTreeContains("src", "visible-child")).toBe(false);
    await app.closeApp();
  });

  it("a branch is OUTSIDE its source's live tree — nothing can cascade to it (ADR 100 ruling 5)", async () => {
    // Why a branch outlives its source: every teardown that reaches a
    // subordinate — `abort({ cascade: true })`, `destroySession`, a parent
    // close — walks the live parent edge, and a branch has none. Asserting the
    // tree is asserting the reach of all of them at once.
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    const source = await app.createSession({ sessionId: "src" });

    const worker = await app.createChildSession({
      agent: React.createElement(MinimalAgent),
      parentSessionId: "src",
      sessionId: "worker",
      internal: true,
      from: { sessionId: "src", inherited: false, anchored: false },
    });
    const branch = await app.createChildSession({
      agent: React.createElement(MinimalAgent),
      sessionId: "branch-outliver",
      from: { sessionId: "src", inherited: true, anchored: false },
    });

    // The worker is subordinate; the branch stands beside its source.
    expect(app.sessionTree("src")).toContain(worker.id);
    expect(app.sessionTree("src")).not.toContain(branch.id);
    expect(app.sessionTreeContains("src", branch.id)).toBe(false);

    // …and closing the source leaves it live and usable.
    void source;
    await app.closeSession("src");
    expect(app.getSession("src")).toBeUndefined();
    expect(app.getSession(branch.id)?.id).toBe(branch.id);
    await app.closeApp();
  });
});

describe("createSession substrate slots — instance form (sharing across sessions)", () => {
  it("session uses the same bus instance when passed as an instance", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
    });
    const sharedSessionBus = new LocalEventBus();
    const sessionA = await app.createSession({ bus: sharedSessionBus });
    const sessionB = await app.createSession({ bus: sharedSessionBus });
    expect((sessionA as unknown as { bus: EventBus }).bus).toBe(sharedSessionBus);
    expect((sessionB as unknown as { bus: EventBus }).bus).toBe(sharedSessionBus);
    // closeApp shouldn't crash even though the shared bus is referenced
    // twice — factories never registered close on it.
    await app.closeApp();
  });
});

const echo: ToolDeclaration = {
  id: "t.echo",
  name: "echo",
  description: "Echo",
  inputSchema: jsonSchema({ type: "object" }),
  exposure: ["model", "dispatch"],
  handlerRef: "h.echo",
};

const toolHandlers = new Map([
  ["h.echo", async (): Promise<ContentBlock[]> => [blocks.text("echo")]],
]);

function substrateOf(owner: unknown): AppSubstrate {
  return owner as AppSubstrate;
}

/** Identity per slot — a failing `toBe` on a substrate instance pretty-prints it out of memory. */
function sameInstances(a: AppSubstrate, b: AppSubstrate): Record<keyof AppSubstrate, boolean> {
  return {
    journal: a.journal === b.journal,
    bus: a.bus === b.bus,
    inbox: a.inbox === b.inbox,
  };
}

function recordBus(bus: EventBus): ProtocolEvent[] {
  const seen: ProtocolEvent[] = [];
  Effect.runFork(
    Stream.runForEach(bus.subscribe({}), (event) =>
      Effect.sync(() => {
        seen.push(event);
      }),
    ),
  );
  return seen;
}

async function journaled(journal: OperationJournal): Promise<readonly ProtocolEvent[]> {
  return Chunk.toReadonlyArray(
    await Effect.runPromise(Stream.runCollect(journal.readByQuery({}, "beginning"))),
  );
}

const TOOL_CALL = "tool:command:dispatch";
const TASK = "session:channel:task-status";
const ELICITATION = "elicitation:command:elicit";

function namesIn(events: readonly ProtocolEvent[], names: readonly string[]): string[] {
  return names.filter((name) => events.some((e) => e.name === name));
}

async function answerPendingAsk(
  session: SessionHarnessProtocol<unknown>,
  value: string,
): Promise<void> {
  const harness = session.elicitation as ElicitationHarness;
  await waitFor(() => harness.pendingCount() === 1, { description: "an ask to be raised" });
  const frame = (await session.channelSnapshot("elicitation"))?.payload as ElicitationSnapshotFrame;
  await harness.respond({
    correlationId: frame.requests[0]!.correlationId,
    outcome: "accepted",
    value,
  });
}

describe("a session's own substrate carries its sub-harnesses", () => {
  it("a tool call, a task and an elicitation land on the session's bus, journal and inbox — none on the app's", async () => {
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
      tools: [echo],
      toolHandlers,
    });
    const own = {
      bus: new LocalEventBus(),
      inbox: new LocalInbox(),
      journal: new MemoryJournal(),
    };
    const appSubstrate = substrateOf(app);
    const onAppBus = recordBus(appSubstrate.bus);
    const onSessionBus = recordBus(own.bus);
    await new Promise((r) => setImmediate(r));

    const session = await app.createSession({ sessionId: "own", ...own });
    await session.tools.dispatch("echo", {});
    const task = session.tasks.submit<readonly ContentBlock[]>(async (ctx) => [
      blocks.text(await ctx.elicit.text("Approve?")),
    ]);
    await answerPendingAsk(session, "approved");
    expect(await task.result).toEqual([blocks.text("approved")]);

    const all = [TOOL_CALL, TASK, ELICITATION];
    expect(namesIn(onSessionBus, all)).toEqual(all);
    expect(namesIn(onAppBus, all)).toEqual([]);
    expect(namesIn(await journaled(own.journal), all)).toEqual([TOOL_CALL, ELICITATION]);
    expect(namesIn(await journaled(appSubstrate.journal), all)).toEqual([]);
    expect(own.inbox.registeredAddresses()).toEqual(
      expect.arrayContaining([
        "session:own",
        "tool:own",
        "tasks:own:tasks",
        "elicitation:own:elicitation",
        "resources:own:resources",
      ]),
    );
    expect(
      (appSubstrate.inbox as LocalInbox).registeredAddresses().filter((a) => a.includes("own")),
    ).toEqual([]);

    await app.closeApp();
  });

  it("an extension installs on the session's substrate, resolved once from the app's session defaults", async () => {
    let installed: AppSubstrate | undefined;
    const probe: SessionExtension = {
      name: "substrate-probe",
      target: "session",
      install: (installer) => {
        installed = installer.substrate;
      },
    };
    const app = await createApp(React.createElement(MinimalAgent), {
      modelExecutor: mkExecutor(),
      target: mkTarget(),
      extensions: [probe],
      session: {
        bus: LocalEventBus.factory(),
        inbox: LocalInbox.factory(),
        journal: MemoryJournal.factory(),
      },
    });
    const session = await app.createSession();
    const own = substrateOf(session);

    expect(sameInstances(own, substrateOf(app))).toEqual({
      journal: false,
      bus: false,
      inbox: false,
    });
    expect(sameInstances(installed!, own)).toEqual({ journal: true, bus: true, inbox: true });
    expect(sameInstances(substrateOf(session.tasks), own)).toEqual({
      journal: true,
      bus: true,
      inbox: true,
    });

    await app.closeApp();
  });
});
