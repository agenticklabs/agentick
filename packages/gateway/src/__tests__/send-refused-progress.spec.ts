/**
 * A `session/send` refused before it becomes an execution still ends the
 * caller's progress stream.
 *
 * The caller opens that stream before it sends, and only the server ends it.
 * The end used to be sent solely from the execution's fan-out, so a refused
 * send — a guard's veto on `session:send` — left the caller's event iterator
 * open forever, and a chat UI waiting on it showed a turn that never began as
 * still thinking.
 */

import { describe, expect, it, vi } from "vitest";

import { sessionWireExtension } from "../wire/session-extension.js";

type Handler = (params: Record<string, unknown>, ctx: unknown) => Promise<unknown>;
const send = (sessionWireExtension as unknown as { methods: Record<string, Handler> }).methods[
  "session/send"
]!;

function wire() {
  const reporter = { push: vi.fn(), close: vi.fn() };
  return {
    reporter,
    wire: { progress: vi.fn(() => reporter), registerCancel: vi.fn() },
  };
}

describe("session/send refused before an execution exists", () => {
  const veto = Object.assign(new Error("You have used this month's turns."), { outcome: "vetoed" });

  it("ends the caller's progress stream, then reports the refusal", async () => {
    const { reporter, wire: w } = wire();
    const ctx = { wire: w, session: { id: "s1", send: () => Promise.reject(veto) } };

    await expect(
      send({ sessionId: "s1", messages: [], _meta: { progressToken: "p-1" } }, ctx),
    ).rejects.toBe(veto);

    expect(w.progress).toHaveBeenCalledWith("p-1");
    expect(reporter.close).toHaveBeenCalledTimes(1);
    expect(reporter.push).not.toHaveBeenCalled();
  });

  it("opens no stream when the caller asked for none", async () => {
    const { wire: w } = wire();
    const ctx = { wire: w, session: { id: "s1", send: () => Promise.reject(veto) } };

    await expect(send({ sessionId: "s1", messages: [] }, ctx)).rejects.toBe(veto);

    expect(w.progress).not.toHaveBeenCalled();
  });
});
