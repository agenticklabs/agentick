import { describe, expect, it, vi } from "vitest";
import { Effect, Exit } from "effect";
import { AskTimeout, HandlerError } from "@agentick/spec";
import { runInboxConformance } from "@agentick/spec-conformance";
import { LocalInbox } from "../substrate/local-inbox.js";

describe("LocalInbox — conformance", () => {
  runInboxConformance(() => new LocalInbox());
});

describe("LocalInbox — a tell's failure is reported", () => {
  it("reaches the configured sink with the address, the message and the error", async () => {
    const onTellError = vi.fn();
    const inbox = new LocalInbox({ onTellError });
    await Effect.runPromise(
      inbox.register("session:s1", () => Effect.fail(new HandlerError({ cause: "nope" }))),
    );
    await Effect.runPromise(
      inbox.send("session:s1", { type: "session:task-wake", messageId: "m1" }),
    );
    await new Promise((r) => setImmediate(r));
    expect(onTellError).toHaveBeenCalledTimes(1);
    const [address, message, error] = onTellError.mock.calls[0]!;
    expect(address).toBe("session:s1");
    expect(message).toMatchObject({ type: "session:task-wake", messageId: "m1" });
    expect(error).toBeInstanceOf(HandlerError);
  });

  it("reaches the console when no sink is configured", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const inbox = new LocalInbox();
      await Effect.runPromise(
        inbox.register("session:s2", () => Effect.fail(new HandlerError({ cause: "nope" }))),
      );
      await Effect.runPromise(inbox.send("session:s2", { type: "ping", messageId: "m2" }));
      await new Promise((r) => setImmediate(r));
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0]![0])).toContain("session:s2");
    } finally {
      error.mockRestore();
    }
  });
});

describe("LocalInbox — an ask that times out interrupts its handler", () => {
  it("the handler's fiber is interrupted, not left running", async () => {
    const inbox = new LocalInbox();
    let interrupted = false;
    await Effect.runPromise(
      inbox.register("slow:1", () =>
        Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true;
            }),
          ),
        ),
      ),
    );
    const exit = await Effect.runPromiseExit(
      inbox.ask("slow:1", { type: "wait", messageId: "m3" }, { timeoutMs: 10 }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit) && exit.cause._tag === "Fail") {
      expect(exit.cause.error).toBeInstanceOf(AskTimeout);
    }
    await new Promise((r) => setImmediate(r));
    expect(interrupted).toBe(true);
    expect(inbox.idempotencyStats().inFlight).toBe(0);
  });
});
