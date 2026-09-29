import { describe, expect, expectTypeOf, it } from "vitest";
import type {
  MessageSource as SpecMessageSource,
  WireMethods as SpecWireMethods,
} from "@agentick/spec";
import type { MessageSource } from "agentick";
import { forMethod, type WireMethods as ClientWireMethods } from "agentick/client";
import { defineWireExtension, type WireMethods } from "agentick/server";

declare module "agentick/server" {
  interface WireMethods {
    "orders/status": {
      params: { id: string };
      result: { status: "pending" | "shipped" };
    };
  }
}

declare module "agentick" {
  interface MessageSource {
    slack: { channel: string };
  }
}

describe('declare module "agentick" augments MessageSource', () => {
  it("merges into spec's interface", () => {
    expectTypeOf<SpecMessageSource["slack"]>().toEqualTypeOf<{ channel: string }>();
    expectTypeOf<MessageSource>().toEqualTypeOf<SpecMessageSource>();
  });

  it("negative control: a source nobody declared is not a key", () => {
    // @ts-expect-error: "teams" was never declared
    type Teams = SpecMessageSource["teams"];
    expectTypeOf<Teams>().toBeAny();
  });
});

describe('declare module "agentick/server" augments WireMethods', () => {
  it("merges into the interface spec, the server entry and the client entry share", () => {
    expectTypeOf<SpecWireMethods["orders/status"]["params"]>().toEqualTypeOf<{ id: string }>();
    expectTypeOf<ClientWireMethods["orders/status"]>().toEqualTypeOf<
      WireMethods["orders/status"]
    >();
  });

  it("types a client forMethod middleware from the augmented row", async () => {
    const seen: unknown[] = [];
    const normalized = forMethod("orders/status", async (params, next) => {
      expectTypeOf(params).toEqualTypeOf<{ id: string }>();
      const result = await next({ id: params.id.trim() });
      expectTypeOf(result).toEqualTypeOf<{ status: "pending" | "shipped" }>();
      return result;
    });

    await normalized(
      { id: " o1 " },
      async (params) => {
        seen.push(params);
        return { status: "pending" };
      },
      { method: "orders/status" },
    );
    expect(seen).toEqual([{ id: "o1" }]);
  });

  it("types a wire extension's handler from the augmented row", () => {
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

  it("negative control: a row nobody declared is not a method", () => {
    // @ts-expect-error: "orders/cancel" was never declared
    type Cancel = WireMethods["orders/cancel"];
    // @ts-expect-error: "orders/cancel" was never declared
    forMethod("orders/cancel", async (params, next) => next(params));
    expectTypeOf<Cancel>().toBeAny();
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
