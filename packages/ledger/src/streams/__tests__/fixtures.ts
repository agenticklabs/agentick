import type { Schema } from "../events.js";
import { decider, refuse } from "../decider.js";
import { events } from "../events.js";
import { fold } from "../fold.js";

/** A schema from a type guard: enough for tests, and the shape any schema library gives. */
export const schema = <T>(guard: (value: unknown) => value is T, what: string): Schema<T> => ({
  parse(value) {
    if (!guard(value)) throw new Error(`not ${what}: ${JSON.stringify(value)}`);
    return value;
  },
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export interface Placed {
  sku: string;
  qty: number;
}
export interface Paid {
  amount: number;
}
export interface Shipped {
  carrier: string;
}

export const Order = events("order/*", {
  placed: {
    v: 1,
    schema: schema(
      (v): v is Placed => isRecord(v) && typeof v.sku === "string" && typeof v.qty === "number",
      "Placed",
    ),
  },
  paid: {
    v: 1,
    schema: schema((v): v is Paid => isRecord(v) && typeof v.amount === "number", "Paid"),
  },
  shipped: {
    v: 1,
    schema: schema((v): v is Shipped => isRecord(v) && typeof v.carrier === "string", "Shipped"),
  },
});

export interface OrderState {
  status: "new" | "paid" | "shipped";
  lines: Placed[];
  total: number;
  seen: number;
}

export const orderState = fold<OrderState>()(Order, {
  name: "order-state",
  version: 1,
  init: () => ({ status: "new", lines: [], total: 0, seen: 0 }),
  apply: (s, e) => {
    const seen = s.seen + 1;
    if (e.unknown || e.redacted) return { ...s, seen };
    switch (e.type) {
      case "placed":
        return { ...s, seen, lines: [...s.lines, e.data] };
      case "paid":
        return { ...s, seen, status: "paid", total: s.total + e.data.amount };
      case "shipped":
        return { ...s, seen, status: "shipped" };
    }
  },
});

export const order = decider(orderState, {
  place: (s, cmd: Placed) => (s.status === "new" ? [Order.placed(cmd)] : refuse("closed")),
  pay: (s, cmd: { amount: number }) =>
    s.status === "new" ? [Order.paid({ amount: cmd.amount })] : refuse("already paid", s.status),
  ship: (s, cmd: { carrier: string }) =>
    s.status === "paid" ? [Order.shipped(cmd)] : refuse(`cannot ship while ${s.status}`),
  touch: () => [],
});

export const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
export const decodeText = (bytes: Uint8Array | null): string | null =>
  bytes === null ? null : new TextDecoder().decode(bytes);
