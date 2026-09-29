import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type {
  ClientMiddlewareContext,
  SessionSendParams,
  SessionSendResult,
  WireParams,
} from "@agentick/spec";

import { forMethod } from "../for-method.js";

const sendParams: SessionSendParams = {
  sessionId: "s1",
  maxTicks: 3,
};

const sendResult = {
  executionId: "e1",
} as unknown as SessionSendResult;

function ctxFor(method: string): ClientMiddlewareContext {
  return {
    method,
    sessionId: "s1",
  };
}

describe("forMethod", () => {
  it("types params, next and the result from the method's WireMethods row", async () => {
    const mw = forMethod("session/send", async (params, next, ctx) => {
      expectTypeOf(params).toEqualTypeOf<SessionSendParams>();
      expectTypeOf(ctx.method).toEqualTypeOf<"session/send">();
      const result = await next({
        ...params,
        maxTicks: params.maxTicks ?? 8,
      });
      expectTypeOf(result).toEqualTypeOf<SessionSendResult>();
      return result;
    });

    const next = vi.fn(async (_params: unknown) => sendResult);
    await expect(mw(sendParams, next, ctxFor("session/send"))).resolves.toBe(sendResult);
    expect(next).toHaveBeenCalledWith({
      sessionId: "s1",
      maxTicks: 3,
    });
  });

  it("rejects a middleware whose result does not match the row", () => {
    // @ts-expect-error: session/send resolves a SessionSendResult, not a string
    forMethod("session/send", async () => "done");
  });

  it("rejects a method nobody declared", () => {
    // @ts-expect-error: "orders/cancel" is not a WireMethods row
    forMethod("orders/cancel", async (params, next) => next(params));
  });

  it("passes every other method straight through without invoking the middleware", async () => {
    const inner = vi.fn(async (params: WireParams<"session/send">, next) => next(params));
    const mw = forMethod("session/send", inner);
    const params = {
      appId: "a1",
    };
    const next = vi.fn(async (p: unknown) => ({
      echoed: p,
    }));

    const result = await mw(params, next, ctxFor("gateway/get_app"));

    expect(inner).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
    expect(next.mock.calls[0]![0]).toBe(params);
    expect(result).toEqual({
      echoed: params,
    });
  });
});
