import { describe, expect, expectTypeOf, it } from "vitest";
import type {
  MessageSource as SpecMessageSource,
  WireMethods as SpecWireMethods,
} from "@agentick/spec";
import type { MessageSource } from "agentick";
import type { WireMethods as ClientWireMethods } from "agentick/client";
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
