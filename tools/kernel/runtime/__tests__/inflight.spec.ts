import { describe, expect, it } from "vitest";
import { InFlight } from "../inflight.ts";
import { never, tick } from "./fixtures.ts";

describe("InFlight", () => {
  it("counts tracked promises until each settles, fulfilled or rejected", async () => {
    const inflight = new InFlight();
    const ok = Promise.withResolvers<void>();
    const bad = Promise.withResolvers<void>();
    inflight.track(ok.promise);
    inflight.track(bad.promise).catch(() => {});
    expect(inflight.count).toBe(2);
    ok.resolve();
    bad.reject(new Error("x"));
    await tick();
    expect(inflight.count).toBe(0);
  });

  it("track returns the same promise it was given", () => {
    const inflight = new InFlight();
    const work = Promise.resolve(1);
    expect(inflight.track(work)).toBe(work);
  });

  it("settled resolves 0 when every tracked promise settles within grace", async () => {
    const inflight = new InFlight();
    inflight.track(tick(5));
    await expect(inflight.settled(1_000)).resolves.toBe(0);
  });

  it("settled resolves the unsettled count when grace expires", async () => {
    const inflight = new InFlight();
    inflight.track(never());
    inflight.track(never());
    inflight.track(tick(1));
    await expect(inflight.settled(20)).resolves.toBe(2);
  });

  it("settled also waits for work tracked while it is already waiting", async () => {
    const inflight = new InFlight();
    const late = Promise.withResolvers<void>();
    inflight.track(tick(1).then(() => void inflight.track(late.promise)));
    const settled = inflight.settled(Infinity);
    await tick(5);
    late.resolve();
    await expect(settled).resolves.toBe(0);
  });

  it("settled with Infinity grace waits for completion instead of firing a 1ms timer", async () => {
    const inflight = new InFlight();
    inflight.track(tick(30));
    await expect(inflight.settled(Infinity)).resolves.toBe(0);
  });
});
