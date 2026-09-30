import { Effect, Fiber, Runtime } from "effect";
import { describe, expect, it } from "vitest";
import { createLeakCheck } from "../testing/leak-check.js";

describe("createLeakCheck", () => {
  it("passes when nothing is left behind", async () => {
    await createLeakCheck().assertNoLeaks();
  });

  it("names a fiber still running on a supervised runtime", async () => {
    const leaks = createLeakCheck();
    const runtime = await Effect.runPromise(
      Effect.runtime<never>().pipe(Effect.provide(leaks.layer)),
    );
    const fiber = Runtime.runFork(runtime)(Effect.never);
    await expect(leaks.assertNoLeaks()).rejects.toThrow(/live fiber/);
    await Effect.runPromise(Fiber.interrupt(fiber));
  });

  it("names a pending timer", async () => {
    const leaks = createLeakCheck();
    const timer = setTimeout(() => {}, 10_000);
    await expect(leaks.assertNoLeaks()).rejects.toThrow(/new pending Timeout/);
    clearTimeout(timer);
  });

  it("names an abort listener left on a tracked signal", async () => {
    const leaks = createLeakCheck();
    leaks.controller().signal.addEventListener("abort", () => {});
    await expect(leaks.assertNoLeaks()).rejects.toThrow(/1 abort listener/);
  });
});
