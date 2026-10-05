import { describe, expect, it } from "vitest";
import { Nursery, nursery } from "../nursery.ts";
import { tick, untilAborted } from "./fixtures.ts";

describe("Nursery", () => {
  it("a block that exits normally awaits every child, then releases", async () => {
    const order: string[] = [];
    {
      await using nursery = new Nursery("n");
      nursery.spawn(async () => {
        await tick(10);
        order.push("slow child");
      });
      nursery.spawn(async () => void order.push("fast child"));
    }
    expect(order).toEqual(["fast child", "slow child"]);
  });

  it("a normal exit does not abort children", async () => {
    let sawAbort: boolean | undefined;
    {
      await using nursery = new Nursery("n");
      nursery.spawn(async (signal) => {
        await tick(5);
        sawAbort = signal.aborted;
      });
    }
    expect(sawAbort).toBe(false);
  });

  it("a normal exit also awaits children spawned by children", async () => {
    const order: string[] = [];
    {
      await using nursery = new Nursery("n");
      nursery.spawn(async () => {
        await tick(1);
        nursery.spawn(async () => {
          await tick(5);
          order.push("grandchild");
        });
      });
    }
    expect(order).toEqual(["grandchild"]);
  });

  it("a block that calls abort(error) and throws: children are aborted and awaited, the block's error propagates unwrapped", async () => {
    const failure = new Error("block threw");
    const observed: string[] = [];
    const run = async () => {
      await using nursery = new Nursery("n");
      nursery.spawn(async (signal) => {
        await untilAborted(signal).catch(() => tick(5));
        observed.push(`child saw aborted=${signal.aborted}`);
      });
      try {
        throw failure;
      } catch (error) {
        nursery.abort(error);
        throw error;
      }
    };
    await expect(run()).rejects.toBe(failure);
    expect(observed).toEqual(["child saw aborted=true"]);
  });

  it("a rejecting child aborts its siblings and the nursery rethrows that rejection", async () => {
    const failure = new Error("child failed");
    let siblingReason: unknown;
    const run = async () => {
      await using nursery = new Nursery("n");
      nursery
        .spawn(async (signal) => {
          await untilAborted(signal);
        })
        .catch((reason: unknown) => (siblingReason = reason));
      nursery
        .spawn(async () => {
          throw failure;
        })
        .catch(() => {});
    };
    await expect(run()).rejects.toBe(failure);
    expect(siblingReason).toBe(failure);
  });

  it("settled() reports results in spawn order regardless of completion order", async () => {
    await using nursery = new Nursery("n");
    nursery.spawn(async () => {
      await tick(10);
      return "first";
    });
    nursery.spawn(async () => "second");
    expect(await nursery.settled()).toEqual([
      { status: "fulfilled", value: "first" },
      { status: "fulfilled", value: "second" },
    ]);
  });

  it("an aborted parent signal aborts the children; their abort rejections are not child failures", async () => {
    const parent = new AbortController();
    const nursery = new Nursery("n", { parentSignal: parent.signal });
    const child = nursery.spawn(untilAborted);
    parent.abort("parent gone");
    await expect(child).rejects.toBe("parent gone");
    await expect(nursery[Symbol.asyncDispose]()).resolves.toBeUndefined();
  });

  it("a block that throws without calling abort still awaits its children: dispose cannot see the block's error", async () => {
    let childFinished = false;
    const run = async () => {
      await using nursery = new Nursery("n");
      nursery.spawn(async () => {
        await tick(5);
        childFinished = true;
      });
      throw new Error("block threw");
    };
    await expect(run()).rejects.toThrow("block threw");
    expect(childFinished).toBe(true);
  });
});

describe("nursery()", () => {
  it("a block that returns awaits every child, releases, and resolves with the block's value", async () => {
    const order: string[] = [];
    const value = await nursery("n", async (n) => {
      n.spawn(async () => {
        await tick(5);
        order.push("child");
      });
      n.spawn(async (signal) => {
        await tick(10);
        order.push(`aborted=${signal.aborted}`);
      });
      return "block value";
    });
    expect(value).toBe("block value");
    expect(order).toEqual(["child", "aborted=false"]);
  });

  it("a block that throws aborts its children, awaits them, and rethrows the block's error unwrapped", async () => {
    const failure = new Error("block threw");
    const observed: string[] = [];
    const run = nursery("n", async (n) => {
      n.spawn(async (signal) => {
        await untilAborted(signal).catch(() => tick(5));
        observed.push(`child saw aborted=${signal.aborted}`);
      }).catch(() => {});
      await tick(1);
      throw failure;
    });
    await expect(run).rejects.toBe(failure);
    expect(observed).toEqual(["child saw aborted=true"]);
  });
});
