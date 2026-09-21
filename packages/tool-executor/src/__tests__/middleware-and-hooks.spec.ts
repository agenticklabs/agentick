/**
 * Tool executor middleware + admission, on the REAL dispatch path (4a.6).
 *
 * `.use` and `.fx.guard` are the base's own surfaces — this harness adds no
 * wrapper for either (ADR 96 retired `guardDispatch`, the tool-typed alias for
 * `guardEffect`). What these pin is therefore not the surfaces' existence but
 * their effect HERE: a guard on `tool:dispatch` decides before the tool
 * HANDLER runs, and a veto reaches the caller as the dispatch terminal. The
 * base-level semantics live in
 * `runtime/src/__tests__/definition-interceptors.spec.ts`.
 */

import { describe, expect, it } from "vitest";
import { Effect } from "effect";

import type { DispatchInput, DispatchResult, ToolRegistration } from "@agentick/spec";
import { jsonSchema } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import { createTestHarness } from "../testing/index.js";

function echoReg(name = "echo"): ToolRegistration {
  return {
    declaration: {
      id: name,
      name,
      description: "echo",
      inputSchema: jsonSchema({ type: "object" }),
      exposure: ["model", "dispatch"],
    },
    handlerRef: `h.${name}`,
    binding: { scope: "runtime" },
  };
}

function dispatchOf(name: string, toolCallId: string, input: unknown = {}): DispatchInput {
  return {
    toolCallId,
    name,
    input,
    context: { via: "model" },
  };
}

/** Raw middleware sees every op on the harness; a dispatch input is the one carrying `context`. */
function isDispatch(input: unknown): input is DispatchInput {
  return typeof input === "object" && input !== null && "context" in input;
}

describe("ToolExecutorHarness — .fx.use(middleware)", () => {
  it("wraps the dispatch body — sees both input and result", async () => {
    const observed: Array<{ phase: string; payload: unknown }> = [];
    const { harness } = await createTestHarness({
      tools: [echoReg()],
      handlers: [
        {
          handlerRef: "h.echo",
          handler: async () => [blocks.text("ran")],
        },
      ],
    });

    // Raw `.fx.use` is global: it wraps the nested `tool:confirm` op too, so
    // scope to the dispatch command by its input.
    harness.fx.use((input, next) =>
      Effect.gen(function* () {
        if (!isDispatch(input)) return yield* next(input);
        observed.push({ phase: "before", payload: input });
        const result = yield* next(input);
        observed.push({ phase: "after", payload: result });
        return result;
      }),
    );

    await harness.dispatch(dispatchOf("echo", "c-mw-1"));
    expect(observed).toHaveLength(2);
    expect(observed[0]).toMatchObject({ phase: "before" });
    expect(observed[1]!.phase).toBe("after");
    expect((observed[1]!.payload as DispatchResult).isError ?? false).toBe(false);
  });

  it("composes outer→inner — first registered is outermost", async () => {
    const order: string[] = [];
    const { harness } = await createTestHarness({
      tools: [echoReg()],
      handlers: [
        {
          handlerRef: "h.echo",
          handler: async () => [blocks.text("x")],
        },
      ],
    });

    harness.fx.use((input, next) =>
      Effect.gen(function* () {
        if (!isDispatch(input)) return yield* next(input);
        order.push("A-in");
        const r = yield* next(input);
        order.push("A-out");
        return r;
      }),
    );
    harness.fx.use((input, next) =>
      Effect.gen(function* () {
        if (!isDispatch(input)) return yield* next(input);
        order.push("B-in");
        const r = yield* next(input);
        order.push("B-out");
        return r;
      }),
    );

    await harness.dispatch(dispatchOf("echo", "c-mw-2"));
    expect(order).toEqual(["A-in", "B-in", "B-out", "A-out"]);
  });

  it("Unsubscribe removes the middleware", async () => {
    let count = 0;
    const { harness } = await createTestHarness({
      tools: [echoReg()],
      handlers: [
        {
          handlerRef: "h.echo",
          handler: async () => [blocks.text("y")],
        },
      ],
    });
    const unsub = harness.fx.use((input, next) =>
      Effect.gen(function* () {
        if (!isDispatch(input)) return yield* next(input);
        count++;
        return yield* next(input);
      }),
    );
    await harness.dispatch(dispatchOf("echo", "c-mw-3"));
    unsub();
    await harness.dispatch(dispatchOf("echo", "c-mw-4"));
    expect(count).toBe(1);
  });
});

describe("ToolExecutorHarness — .fx.guard(decider)", () => {
  it("proceed verdict (or void) lets dispatch run normally", async () => {
    let ran = 0;
    const { harness } = await createTestHarness({
      tools: [echoReg()],
      handlers: [
        {
          handlerRef: "h.echo",
          handler: async () => {
            ran++;
            return [blocks.text("ok")];
          },
        },
      ],
    });
    harness.fx.guard(() => Effect.succeed(undefined));
    const result = await harness.dispatch(dispatchOf("echo", "c-h-1"));
    expect(result.isError ?? false).toBe(false);
    expect(ran).toBe(1);
  });

  it("veto verdict terminates with outcome:vetoed (caller sees the terminal envelope)", async () => {
    let ran = 0;
    const { harness, journal } = await createTestHarness({
      tools: [echoReg()],
      handlers: [
        {
          handlerRef: "h.echo",
          handler: async () => {
            ran++;
            return [blocks.text("should-not-run")];
          },
        },
      ],
    });
    harness.fx.guard(() => Effect.succeed({ kind: "veto", reason: "policy block" } as const));
    // Veto path: BaseHarness's terminate emits terminal:vetoed and
    // replayTerminal causes the caller to receive an
    // OperationOutcomeError (Promise reject).
    await expect(harness.dispatch(dispatchOf("echo", "c-h-2"))).rejects.toMatchObject({
      _tag: "OperationOutcomeError",
    });
    expect(ran).toBe(0);
    void journal;
  });

  it("Unsubscribe removes the handler", async () => {
    let vetoes = 0;
    const { harness } = await createTestHarness({
      tools: [echoReg()],
      handlers: [
        {
          handlerRef: "h.echo",
          handler: async () => [blocks.text("z")],
        },
      ],
    });
    const unsub = harness.fx.guard(() => {
      vetoes++;
      return Effect.succeed({ kind: "veto", reason: "no" } as const);
    });
    await expect(harness.dispatch(dispatchOf("echo", "c-h-3"))).rejects.toBeTruthy();
    expect(vetoes).toBe(1);
    unsub();
    // After unsub, dispatch should succeed.
    const result = await harness.dispatch(dispatchOf("echo", "c-h-4"));
    expect(result.isError ?? false).toBe(false);
  });
});
