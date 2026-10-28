/**
 * A steer returns the in-flight handle to a second consumer. Both must see
 * every event, in order, and the late one must see the turn from its start.
 */

import type { SendResult, StreamEvent } from "@agentick/spec";
import { describe, expect, it } from "vitest";

import { createSessionExecutionHandle } from "../session-execution-handle.js";

const deltaOf = (e: StreamEvent) => (e as { delta: string }).delta;

function created() {
  return createSessionExecutionHandle({
    sessionId: "s1",
    executionId: "e1",
    resultPromise: Promise.resolve({} as SendResult),
    abort: () => Promise.resolve(),
  });
}

const push = (c: ReturnType<typeof created>, delta: string) =>
  c.emit({ type: "content-delta", blockIndex: 0, delta, tick: 1 });

async function collect(events: AsyncIterable<StreamEvent>): Promise<string[]> {
  const out: string[] = [];
  for await (const e of events) out.push(deltaOf(e));
  return out;
}

describe("SessionExecutionHandle fan-out", () => {
  it("two consumers each see every event, in order", async () => {
    const c = created();
    const first = collect(c.handle.events());
    const second = collect(c.handle.events());
    push(c, "a");
    push(c, "b");
    push(c, "c");
    c.close();
    expect(await first).toEqual(["a", "b", "c"]);
    expect(await second).toEqual(["a", "b", "c"]);
  });

  it("a consumer that joins mid-turn sees the turn from its start", async () => {
    const c = created();
    const first = collect(c.handle.events());
    push(c, "a");
    push(c, "b");
    const late = collect(c.handle.events());
    push(c, "c");
    c.close();
    expect(await late).toEqual(["a", "b", "c"]);
    expect(await first).toEqual(["a", "b", "c"]);
  });

  it("one consumer returning early does not end the other", async () => {
    const c = created();
    const whole = collect(c.handle.events());
    const it = c.handle.events()[Symbol.asyncIterator]();
    push(c, "a");
    expect(deltaOf((await it.next()).value)).toBe("a");
    await it.return?.();
    push(c, "b");
    c.close();
    expect(await whole).toEqual(["a", "b"]);
    expect((await it.next()).done).toBe(true);
  });
});
