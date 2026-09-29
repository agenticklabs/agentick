import { describe, expect, expectTypeOf, it } from "vitest";
import type {
  MessageSource as SpecMessageSource,
  WireMethods as SpecWireMethods,
} from "@agentick/spec";
import type { CommandHooks, MessageSource } from "agentick";
import { forMethod, type SessionHandle } from "agentick/client";
import {
  defineWireExtension,
  ErrorCode,
  WireRpcError,
  type WireMethod,
  type WireMethods,
} from "agentick/wire";

declare global {
  namespace Agentick {
    interface WireMethods {
      "orders/status": {
        params: { sessionId: string; id: string };
        result: { status: "pending" | "shipped" };
      };
    }
    interface MessageSource {
      slack?: { channel: string };
    }
    interface ErrorData {
      [-32060]: { orderId: string };
    }
  }
}

type OrdersStatus = {
  params: { sessionId: string; id: string };
  result: { status: "pending" | "shipped" };
};

describe("Agentick.WireMethods is one declaration every view reads", () => {
  it("agentick/wire, @agentick/spec and the global namespace see the same row", () => {
    expectTypeOf<WireMethods["orders/status"]>().toEqualTypeOf<OrdersStatus>();
    expectTypeOf<SpecWireMethods["orders/status"]>().toEqualTypeOf<OrdersStatus>();
    expectTypeOf<Agentick.WireMethods["orders/status"]>().toEqualTypeOf<OrdersStatus>();
  });

  it("grows session.orders.status on the client handle, sessionId bound", () => {
    type Status = SessionHandle["orders"]["status"];
    expectTypeOf<Parameters<Status>[0]>().toEqualTypeOf<{ id: string }>();
    expectTypeOf<ReturnType<Status>>().resolves.toEqualTypeOf<{
      status: "pending" | "shipped";
    }>();
  });

  it("types a client forMethod middleware from the row", async () => {
    const seen: unknown[] = [];
    const normalized = forMethod("orders/status", async (params, next) => {
      expectTypeOf(params).toEqualTypeOf<{ sessionId: string; id: string }>();
      const result = await next({ ...params, id: params.id.trim() });
      expectTypeOf(result).toEqualTypeOf<{ status: "pending" | "shipped" }>();
      return result;
    });

    await normalized(
      { sessionId: "s1", id: " o1 " },
      async (params) => {
        seen.push(params);
        return { status: "pending" };
      },
      { method: "orders/status" },
    );
    expect(seen).toEqual([{ sessionId: "s1", id: "o1" }]);
  });

  it("types a wire extension's handler from the row", () => {
    const orders = defineWireExtension({
      name: "@acme/orders",
      namespace: "orders",
      methods: {
        "orders/status": async ({ id }) => {
          expectTypeOf(id).toBeString();
          return { status: "pending" };
        },
      },
    });
    expect(orders.namespace).toBe("orders");
  });

  it("mints the typed gateway hook for the row", () => {
    type Before = NonNullable<CommandHooks["onBeforeWireOrdersStatus"]>;
    expectTypeOf<Parameters<Before>[0]>().toEqualTypeOf<{ sessionId: string; id: string }>();
  });

  it("negative control: a row nobody declared is no key, namespace or middleware name", () => {
    expectTypeOf<"orders/cancel">().not.toExtend<WireMethod>();
    expectTypeOf<SessionHandle["orders"]>().not.toHaveProperty("cancel");
    expectTypeOf<SessionHandle>().not.toHaveProperty("billing");
    // @ts-expect-error: "orders/cancel" was never declared
    forMethod("orders/cancel", async (params, next) => next(params));
    defineWireExtension({
      name: "@acme/orders",
      namespace: "orders",
      methods: {
        // @ts-expect-error: "orders/cancel" was never declared
        "orders/cancel": async () => ({}),
      },
    });
  });
});

describe("every bundled harness row is typed through agentick/wire", () => {
  it("names each built-in's rows", () => {
    expectTypeOf<
      | "knobs/set"
      | "knobs/commands"
      | "timeline/history"
      | "timeline/compact"
      | "timeline/commands"
      | "gates/list"
      | "gates/clear"
      | "gates/defer"
      | "gates/override"
      | "gates/commands"
      | "state/get"
      | "state/list"
      | "state/set"
      | "state/delete"
      | "tasks/cancel"
      | "resources/list"
      | "resources/read"
      | "resources/commands"
      | "prompts/list"
      | "prompts/invoke"
      | "prompts/commands"
      | "skills/list"
      | "skills/search"
      | "skills/commands"
      | "completions/complete"
    >().toExtend<WireMethod>();
  });

  it("exposes built-in namespaces on the session handle", () => {
    expectTypeOf<SessionHandle>().toHaveProperty("knobs");
    expectTypeOf<SessionHandle["knobs"]>().toHaveProperty("set");
    expectTypeOf<SessionHandle["tasks"]>().toHaveProperty("cancel");
    expectTypeOf<SessionHandle["timeline"]>().toHaveProperty("history");
  });
});

describe("Agentick.MessageSource", () => {
  it("is what agentick and @agentick/spec export", () => {
    expectTypeOf<MessageSource["slack"]>().toEqualTypeOf<{ channel: string } | undefined>();
    expectTypeOf<MessageSource>().toEqualTypeOf<SpecMessageSource>();
    expectTypeOf<MessageSource>().toHaveProperty("prompt");
    expectTypeOf<MessageSource>().toHaveProperty("skill");
  });

  it("negative control: a source nobody declared is not a key", () => {
    expectTypeOf<MessageSource>().not.toHaveProperty("teams");
  });
});

describe("Agentick.ErrorData", () => {
  it("makes an adopter code legal on WireRpcError and types its data", () => {
    const error = new WireRpcError(-32060, "order not found", { orderId: "o1" });
    expectTypeOf(error.code).toEqualTypeOf<-32060>();
    expectTypeOf(error.data).toEqualTypeOf<{ orderId: string } | undefined>();
    expect(error.data).toEqual({ orderId: "o1" });
  });

  it("types the data of a framework code that declares a row", () => {
    const error = new WireRpcError(ErrorCode.AppNotFound, "no app", { appId: "a" });
    expectTypeOf(error.data).toEqualTypeOf<{ readonly appId: string } | undefined>();
  });

  it("negative control: an undeclared code or mismatched data does not compile", () => {
    // @ts-expect-error: -32061 is neither an ErrorCode nor an ErrorData key
    void new WireRpcError(-32061, "unknown");
    // @ts-expect-error: -32060 carries { orderId }
    void new WireRpcError(-32060, "order not found", { id: "o1" });
  });
});
