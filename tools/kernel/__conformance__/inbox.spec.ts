import { describe, expect, it } from "vitest";
import { never } from "../runtime/__tests__/fixtures.ts";
import {
  AddressInUse,
  AddressNotFound,
  AskTimeout,
  HandlerError,
  MemoryInbox,
} from "../substrate/inbox.ts";
import { message } from "./fixtures.ts";

describe("inbox — registration", () => {
  it("rejects duplicate registration at the same address", () => {
    const inbox = new MemoryInbox();
    inbox.open("loop:exec-1", async () => {});
    expect(() => inbox.open("loop:exec-1", async () => {})).toThrow(AddressInUse);
  });

  it("unsubscribe frees the address for re-registration", () => {
    const inbox = new MemoryInbox();
    inbox.open("loop:exec-1", async () => {})[Symbol.dispose]();
    expect(() => inbox.open("loop:exec-1", async () => {})).not.toThrow();
  });
});

describe("inbox — send (tell)", () => {
  it("delivers messages to the registered handler", async () => {
    const inbox = new MemoryInbox();
    let seen: unknown;
    inbox.open("loop:exec-1", async (m) => {
      seen = m.input;
    });
    await inbox.deliver("loop:exec-1", message("m_1", { x: 42 }));
    expect(seen).toEqual({ x: 42 });
  });

  it("AddressNotFound for unknown address", async () => {
    const inbox = new MemoryInbox();
    await expect(inbox.deliver("nobody:x", message("m_1"))).rejects.toBeInstanceOf(AddressNotFound);
  });
});

describe("inbox — ask (rpc)", () => {
  it("returns the handler's value", async () => {
    const inbox = new MemoryInbox();
    inbox.open("calc:1", async (m) => (m.input as { x: number }).x * 2);
    await expect(inbox.deliver("calc:1", message("m_1", { x: 21 }))).resolves.toBe(42);
  });

  it("AskTimeout fires when handler never resolves", async () => {
    const inbox = new MemoryInbox();
    inbox.open("slow:1", never);
    await expect(
      inbox.deliver("slow:1", message("m_timeout"), { timeoutMs: 20 }),
    ).rejects.toBeInstanceOf(AskTimeout);
  });

  it("HandlerError surfaces handler failures", async () => {
    const inbox = new MemoryInbox();
    const nope = new Error("nope");
    inbox.open("boom:1", async () => {
      throw nope;
    });
    const delivered = inbox.deliver("boom:1", message("m_err"));
    await expect(delivered).rejects.toBeInstanceOf(HandlerError);
    await expect(delivered).rejects.toMatchObject({ cause: nope });
  });
});

describe("inbox — idempotency", () => {
  it("same messageId twice runs the handler exactly once (ask)", async () => {
    const inbox = new MemoryInbox();
    let calls = 0;
    inbox.open("once:1", async () => ++calls);
    const m = message("m_dedupe");
    await expect(inbox.deliver("once:1", m)).resolves.toBe(1);
    await expect(inbox.deliver("once:1", m)).resolves.toBe(1);
    expect(calls).toBe(1);
  });

  it("same messageId twice returns the cached ack (send)", async () => {
    const inbox = new MemoryInbox();
    let calls = 0;
    inbox.open("once-tell:1", async () => ({ receivedAt: performance.now(), call: ++calls }));
    const m = message("m_dedupe2");
    const first = await inbox.deliver("once-tell:1", m);
    const second = await inbox.deliver("once-tell:1", m);
    expect(second).toBe(first);
    expect(calls).toBe(1);
  });
});
