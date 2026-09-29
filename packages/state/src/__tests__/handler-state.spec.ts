import { describe, expect, it } from "vitest";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";

import { createHandlerState } from "../handler-state.js";
import { StateHarness } from "../harness.js";

async function handlerStateOverHarness() {
  const harness = new StateHarness(
    "handler-state",
    new MemoryJournal({ capacity: 1_000 }),
    new LocalEventBus(),
    new LocalInbox(),
  );
  await harness.ready;
  return { harness, state: createHandlerState(() => harness) };
}

describe("ctx.state — both call shapes", () => {
  it("set(key, value) and set({ key, value }) write the key", async () => {
    const { harness, state } = await handlerStateOverHarness();
    await state.set("a", 1);
    await state.set({
      key: "b",
      value: 2,
    });
    expect([state.get<number>("a"), state.get<number>("b")]).toEqual([1, 2]);
    await harness.close();
  });

  it("update(key, fn) and update({ key, fn }) apply fn to the current value", async () => {
    const { harness, state } = await handlerStateOverHarness();
    await state.update<number>("n", (current) => (current ?? 0) + 1);
    await state.update({
      key: "n",
      fn: (current) => (current as number) + 1,
    });
    expect(state.get<number>("n")).toBe(2);
    await harness.close();
  });

  it("delete(key) and delete({ key }) remove the key", async () => {
    const { harness, state } = await handlerStateOverHarness();
    await state.set("a", 1);
    await state.set("b", 2);
    await state.delete("a");
    await state.delete({ key: "b" });
    expect([harness.has("a"), harness.has("b")]).toEqual([false, false]);
    await harness.close();
  });

  it("rejects once the session is no longer resolvable", async () => {
    const state = createHandlerState(() => undefined);
    await expect(state.set("a", 1)).rejects.toThrow("no longer resolvable");
  });
});
