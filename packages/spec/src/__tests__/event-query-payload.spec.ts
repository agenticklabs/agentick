import { describe, expectTypeOf, it } from "vitest";

import {
  sessionPersistEventQuery,
  sessionStatusEventQuery,
  type EventQuery,
  type SessionPersistFrame,
  type SessionStatusFrame,
} from "../index.js";

type PayloadOf<Q> = Q extends EventQuery<infer T> ? T : never;

describe("EventQuery<T> names the payload its query selects", () => {
  it("the status and persist constructors carry their frame types", () => {
    expectTypeOf<
      PayloadOf<ReturnType<typeof sessionStatusEventQuery>>
    >().toEqualTypeOf<SessionStatusFrame>();
    expectTypeOf<
      PayloadOf<ReturnType<typeof sessionPersistEventQuery>>
    >().toEqualTypeOf<SessionPersistFrame>();
  });

  it("a typed query still goes where an untyped one is accepted, and not the other way", () => {
    const untyped: EventQuery = sessionStatusEventQuery();
    // @ts-expect-error: an untyped query does not claim to select status frames
    const typed: EventQuery<SessionStatusFrame> = untyped;
    const frame: PayloadOf<ReturnType<typeof sessionPersistEventQuery>> = {
      // @ts-expect-error: a persist frame's record is under `result`
      record: {},
    };
    void typed;
    void frame;
  });
});
