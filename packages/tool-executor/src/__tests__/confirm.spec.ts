/**
 * `tool:confirm` — the ask-or-not step of a dispatch as a command (blueprint
 * 114). The body asks only when `ask` is true; the projection from
 * annotations fills `ask`; hooks and guards on the command are the policy.
 */
import { describe, expect, it } from "vitest";
import { Chunk, Effect, Fiber, Stream } from "effect";
import type { LocalEventBus } from "@agentick/runtime";
import type {
  DispatchInput,
  ProtocolEvent,
  ToolAnnotations,
  ToolConfirmationResolution,
  ToolRegistration,
} from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { createTestHarness } from "../testing/index.js";
import { askFromAnnotations, denied, type ToolConfirmInput } from "../confirm.js";

function tool(name: string, annotations: ToolAnnotations = {}): ToolRegistration {
  return {
    declaration: {
      id: name,
      name,
      description: name,
      inputSchema: jsonSchema({ type: "object" }),
      exposure: ["model"],
      annotations,
    },
    handlerRef: `h.${name}`,
    binding: { scope: "runtime" },
  };
}

function okHandler(name: string, ran: { count: number }) {
  return {
    handlerRef: `h.${name}`,
    handler: async () => {
      ran.count++;
      return [blocks.text("ok")];
    },
  };
}

function dispatchOf(name: string, toolCallId: string): DispatchInput {
  return { toolCallId, name, input: {}, context: { via: "model", sessionId: "s1" } };
}

type EnvelopeWithMetadata = ProtocolEvent & {
  readonly metadata?: Readonly<Record<string, unknown>>;
};

function nextElicitationCorrelationId(bus: LocalEventBus): Promise<string> {
  return Effect.runPromise(
    Stream.runCollect(
      Stream.take(
        bus.subscribe({
          surface: "session",
          name: { exact: "session:channel:elicitation" },
        }) as Stream.Stream<EnvelopeWithMetadata, unknown, never>,
        1,
      ),
    ),
  ).then((chunk) => {
    const env = Array.from(Chunk.toReadonlyArray(chunk))[0]!;
    const id = env.metadata?.correlationId;
    if (typeof id !== "string") throw new Error("expected correlationId");
    return id;
  });
}

function countAsks(bus: LocalEventBus): { count: number } {
  const asked = { count: 0 };
  void Effect.runPromise(
    Stream.runForEach(bus.subscribe({ name: { exact: "session:channel:elicitation" } }), () => {
      asked.count++;
      return Effect.void;
    }),
  ).catch(() => {});
  return asked;
}

describe("tool:confirm — the body", () => {
  it("resolves without asking when the projection says not to; the result carries no record", async () => {
    const ran = { count: 0 };
    const { harness, bus } = await createTestHarness({
      tools: [tool("plain")],
      handlers: [okHandler("plain", ran)],
    });
    const asked = countAsks(bus);
    const result = await harness.dispatch(dispatchOf("plain", "tc-1"));
    expect(ran.count).toBe(1);
    expect(asked.count).toBe(0);
    expect(result.confirmation).toBeUndefined();
    await harness.close();
  });

  it("asks when the projection says to, and stamps asked: true on approval", async () => {
    const ran = { count: 0 };
    const { harness, bus, elicitation } = await createTestHarness({
      tools: [tool("shred", { destructiveHint: true })],
      handlers: [okHandler("shred", ran)],
    });
    const idP = nextElicitationCorrelationId(bus);
    const dispatchP = harness.dispatch(dispatchOf("shred", "tc-2"));
    await elicitation.respond({
      correlationId: await idP,
      outcome: "accepted",
      value: { approved: true },
    });
    const result = await dispatchP;
    expect(ran.count).toBe(1);
    expect(result.confirmation).toMatchObject({ outcome: "approved", asked: true });
    await harness.close();
  });

  it("journals the confirmation as its own op, parented under the dispatch", async () => {
    const { harness, bus } = await createTestHarness({
      tools: [tool("plain")],
      handlers: [okHandler("plain", { count: 0 })],
    });
    const collected: ProtocolEvent[] = [];
    const fiber = Effect.runFork(
      Stream.runForEach(bus.subscribe({}), (e) =>
        Effect.sync(() => {
          collected.push(e);
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 5));
    await harness.dispatch(dispatchOf("plain", "tc-3"));
    await new Promise((r) => setTimeout(r, 10));
    await Effect.runPromise(Fiber.interrupt(fiber));

    const confirm = collected.find(
      (e) => e.name === "tool:command:confirm" && e.phase === "terminal",
    );
    const dispatch = collected.find((e) => e.name === "tool:command:dispatch");
    expect(confirm).toBeDefined();
    expect(confirm!.opId).toBe("tool:confirm:tc-3");
    expect(confirm!.parentOpId).toBe(dispatch!.opId);
    await harness.close();
  });
});

describe("tool:confirm — hooks", () => {
  it("a hook forces an ask on a tool that did not ask for one", async () => {
    const ran = { count: 0 };
    const seen: ToolConfirmInput[] = [];
    const { harness, bus, elicitation } = await createTestHarness({
      tools: [tool("plain")],
      handlers: [okHandler("plain", ran)],
    });
    harness.hooks.onToolConfirm((confirm, next) => {
      seen.push(confirm);
      return next({ ...confirm, ask: true });
    });

    const idP = nextElicitationCorrelationId(bus);
    const dispatchP = harness.dispatch(dispatchOf("plain", "tc-4"));
    await elicitation.respond({
      correlationId: await idP,
      outcome: "accepted",
      value: { approved: true },
    });
    const result = await dispatchP;
    expect(ran.count).toBe(1);
    expect(result.confirmation).toMatchObject({ outcome: "approved", asked: true });
    expect(seen[0]).toMatchObject({ ask: false, declared: false, toolCallId: "tc-4" });
    await harness.close();
  });

  it("a hook retires an ask, and can tell a declared one from a hinted one", async () => {
    const ran = { count: 0 };
    const { harness, bus } = await createTestHarness({
      tools: [
        tool("shred", { destructiveHint: true }),
        tool("wipe", { requiresConfirmation: true }),
      ],
      handlers: [okHandler("shred", ran), okHandler("wipe", ran)],
      defaultConfirmationTimeoutMs: 50,
    });
    harness.hooks.onToolConfirm((confirm, next) => {
      if (confirm.ask && !confirm.declared) return next({ ...confirm, ask: false });
      return next(confirm);
    });
    const asked = countAsks(bus);

    const hinted = await harness.dispatch(dispatchOf("shred", "tc-5"));
    expect(hinted.confirmation).toBeUndefined();
    expect(ran.count).toBe(1);
    expect(asked.count).toBe(0);

    await expect(harness.dispatch(dispatchOf("wipe", "tc-6"))).rejects.toThrow(
      /timed out|timeout/i,
    );
    expect(asked.count).toBe(1);
    expect(ran.count).toBe(1);
    await harness.close();
  });

  it("a hook sees the resolution after next, and remembers an always", async () => {
    const ran = { count: 0 };
    const granted = new Set<string>();
    const { harness, bus, elicitation } = await createTestHarness({
      tools: [tool("shred", { destructiveHint: true })],
      handlers: [okHandler("shred", ran)],
    });
    harness.hooks.onToolConfirm(async (confirm, next) => {
      if (confirm.ask && granted.has(confirm.declaration.name)) {
        return next({ ...confirm, ask: false });
      }
      const resolution = await next(confirm);
      if (resolution.outcome === "approved" && resolution.always) {
        granted.add(confirm.declaration.name);
      }
      return resolution;
    });
    const asked = countAsks(bus);

    const idP = nextElicitationCorrelationId(bus);
    const firstP = harness.dispatch(dispatchOf("shred", "tc-7"));
    await elicitation.respond({
      correlationId: await idP,
      outcome: "accepted",
      value: { approved: true, always: true },
    });
    const first = await firstP;
    expect(first.confirmation).toMatchObject({ outcome: "approved", asked: true, always: true });

    const second = await harness.dispatch(dispatchOf("shred", "tc-8"));
    expect(second.confirmation).toBeUndefined();
    expect(asked.count).toBe(1);
    expect(ran.count).toBe(2);
    await harness.close();
  });

  it("a hook denies without asking by returning a resolution", async () => {
    const ran = { count: 0 };
    const { harness, bus } = await createTestHarness({
      tools: [tool("plain")],
      handlers: [okHandler("plain", ran)],
    });
    harness.hooks.onToolConfirm((confirm) =>
      Promise.resolve(denied(confirm, "disabled for this account")),
    );
    const asked = countAsks(bus);

    const result = await harness.dispatch(dispatchOf("plain", "tc-9"));
    expect(ran.count).toBe(0);
    expect(asked.count).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.executedBy).toBe("agentick");
    expect(result.content[0]).toEqual(
      blocks.text('Tool "plain" denied: disabled for this account'),
    );
    expect(result.confirmation).toMatchObject({ outcome: "denied", asked: false });
    await harness.close();
  });

  it("a guard on the command vetoes before any hook runs", async () => {
    const ran = { count: 0 };
    let hookRan = 0;
    const { harness, bus } = await createTestHarness({
      tools: [tool("plain")],
      handlers: [okHandler("plain", ran)],
    });
    harness.hooks.onToolConfirm((confirm, next) => {
      hookRan++;
      return next(confirm);
    });
    harness.guard({ toolConfirm: () => ({ kind: "veto", reason: "not here" }) });
    const asked = countAsks(bus);

    await expect(harness.dispatch(dispatchOf("plain", "tc-10"))).rejects.toThrow(/vetoed/);
    expect(hookRan).toBe(0);
    expect(ran.count).toBe(0);
    expect(asked.count).toBe(0);
    await harness.close();
  });
});

describe("askFromAnnotations — the projection", () => {
  const ctx = { toolCallId: "x", sessionId: "s1" } as never; // the predicate form receives the dispatch ctx
  const project = (annotations: ToolAnnotations) =>
    askFromAnnotations(tool("x", annotations).declaration, {}, ctx);

  it("declared wins, boolean or predicate, and says so", async () => {
    expect(await project({ requiresConfirmation: true })).toEqual({ ask: true, declared: true });
    expect(await project({ requiresConfirmation: false, destructiveHint: true })).toEqual({
      ask: false,
      declared: true,
    });
    expect(await project({ requiresConfirmation: async () => true })).toEqual({
      ask: true,
      declared: true,
    });
  });

  it("falls back to the hints: destructive asks, read-only never does, read-only wins, unhinted proceeds", async () => {
    expect(await project({ destructiveHint: true })).toEqual({ ask: true, declared: false });
    expect(await project({ readOnlyHint: true })).toEqual({ ask: false, declared: false });
    expect(await project({ readOnlyHint: true, destructiveHint: true })).toEqual({
      ask: false,
      declared: false,
    });
    expect(await project({})).toEqual({ ask: false, declared: false });
  });
});

void (undefined as unknown as ToolConfirmationResolution);
