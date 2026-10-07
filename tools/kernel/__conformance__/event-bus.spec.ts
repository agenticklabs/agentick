import { describe, expect, it } from "vitest";
import { BusNode } from "../substrate/bus.ts";

describe("event bus — fan-out", () => {
  it("delivers to matching subscribers; ignores non-matching", () => {
    const bus = new BusNode("root");
    const seen: unknown[] = [];
    bus.subscribe(
      (topic) => topic.startsWith("tool:"),
      (payload) => seen.push(payload),
    );
    bus.publish("session:x", "a");
    bus.publish("tool:x", "b");
    expect(seen).toEqual(["b"]);
  });

  it("publish with no subscribers is a no-op", () => {
    expect(() => new BusNode("root").publish("solo", 1)).not.toThrow();
  });
});

describe("event bus — keeping-up subscriber receives every published event", () => {
  it("delivers a sequence in order", () => {
    const bus = new BusNode("root");
    const seen: unknown[] = [];
    bus.subscribe("t", (payload) => seen.push(payload));
    bus.publish("t", 1);
    bus.publish("t", 2);
    bus.publish("t", 3);
    expect(seen).toEqual([1, 2, 3]);
  });
});

describe("event bus — publishBatch + hasSubscriberFor", () => {
  it("publishBatch delivers each in order", () => {
    const bus = new BusNode("root");
    const seen: unknown[] = [];
    bus.subscribe(
      () => true,
      (payload, topic) => seen.push(`${topic}=${String(payload)}`),
    );
    bus.publishBatch([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);
    expect(seen).toEqual(["a=1", "b=2", "c=3"]);
  });

  it("hasSubscriberFor false with none", () => {
    expect(new BusNode("root").hasSubscriberFor("tool:x")).toBe(false);
  });

  it("hasSubscriberFor reflects a matching subscriber", () => {
    const bus = new BusNode("root");
    const subscription = bus.subscribe(
      (topic) => topic.startsWith("tool:"),
      () => {},
    );
    expect(bus.hasSubscriberFor("tool:x")).toBe(true);
    expect(bus.hasSubscriberFor("session:x")).toBe(false);
    subscription[Symbol.dispose]();
    expect(bus.hasSubscriberFor("tool:x")).toBe(false);
  });
});
