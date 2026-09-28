import { describe, expect, it, vi } from "vitest";
import type { ModelSource, RealizedModel, RegisteredModel } from "@agentick/spec";

import { InMemoryModelBridge } from "../bridges/in-memory-model-bridge.js";

const target = { kind: "language-model", provider: "p", modelId: "m" } as const;
const registered = (): RegisteredModel => ({ modelExecutor: {} as never, target });
const adapter = (): ModelSource => ({ provider: "p" }) as unknown as ModelSource;

function realizer() {
  const released: RealizedModel[] = [];
  const realize = vi.fn((): RealizedModel => {
    const model: RealizedModel = {
      ...registered(),
      release: async () => {
        released.push(model);
      },
    };
    return model;
  });
  return { realize, released };
}

describe("InMemoryModelBridge", () => {
  it("InMemoryModelBridge realizes an adapter once, on first resolve", () => {
    const { realize } = realizer();
    const bridge = new InMemoryModelBridge({ realize });
    bridge.register("a", adapter());
    expect(realize).not.toHaveBeenCalled();
    const first = bridge.resolve("a");
    expect(bridge.resolve("a")).toBe(first);
    expect(bridge.current()).toBe(first);
    expect(realize).toHaveBeenCalledTimes(1);
  });

  it("retires on replace and unsubscribe, never releases a caller-owned RegisteredModel", async () => {
    const { realize, released } = realizer();
    const bridge = new InMemoryModelBridge({ realize });
    bridge.register("a", adapter());
    const replaced = bridge.resolve("a");
    const unregister = bridge.register("a", adapter());
    const current = bridge.resolve("a");
    unregister();
    bridge.register("b", registered());
    bridge.resolve("b");

    await bridge.releaseRetired();
    expect(released).toEqual([replaced, current]);
    expect(bridge.resolve("a")).toBeUndefined();

    await bridge.close();
    expect(released).toHaveLength(2);
  });

  it("a stale unsubscribe does not remove the entry that replaced it", () => {
    const bridge = new InMemoryModelBridge();
    const stale = bridge.register("a", registered());
    const live = registered();
    bridge.register("a", live);
    stale();
    expect(bridge.resolve("a")).toBe(live);
  });

  it("throws ModelRealizerMissingError without a realizer", () => {
    const bridge = new InMemoryModelBridge();
    bridge.register("a", adapter());
    expect(() => bridge.resolve("a")).toThrow(
      expect.objectContaining({ _tag: "ModelRealizerMissingError" }),
    );
  });
});
