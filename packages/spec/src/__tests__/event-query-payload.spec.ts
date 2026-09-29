import { describe, expectTypeOf, it } from "vitest";

import {
  logEventQuery,
  progressEventQuery,
  sessionPersistEventQuery,
  sessionStatusEventQuery,
  timelineEventQuery,
  type EventEnvelope,
  type EventQuery,
  type LogEventPayload,
  type ProgressEventPayload,
  type ProtocolEvent,
  type SessionPersistFrame,
  type SessionStatusFrame,
  type TimelineAppendInput,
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

  it("the signal and timeline constructors carry their payload types", () => {
    expectTypeOf<PayloadOf<ReturnType<typeof logEventQuery>>>().toEqualTypeOf<LogEventPayload>();
    expectTypeOf<
      PayloadOf<ReturnType<typeof progressEventQuery>>
    >().toEqualTypeOf<ProgressEventPayload>();
    expectTypeOf<
      PayloadOf<ReturnType<typeof timelineEventQuery>>
    >().toEqualTypeOf<TimelineAppendInput>();
  });

  it("ProtocolEvent<T> carries a present payload of T; unparameterized it is the envelope", () => {
    expectTypeOf<ProtocolEvent<LogEventPayload>["payload"]>().toEqualTypeOf<LogEventPayload>();
    expectTypeOf<ProtocolEvent>().toEqualTypeOf<EventEnvelope>();
  });
});
