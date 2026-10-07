import { getEventListeners } from "node:events";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { Owner, OwnerClosed, type OwnerFailure } from "../owner.ts";
import { never, tick, untilAborted } from "./fixtures.ts";

setFlagsFromString("--expose-gc");

const nested = (parent: Owner, label: string) =>
  parent.use(new Owner(label, { parentSignal: parent.signal }));
const collectGarbage = runInNewContext("gc") as () => void;

async function openAndCloseChildren(parent: Owner, count: number): Promise<WeakRef<Owner>[]> {
  const refs: WeakRef<Owner>[] = [];
  for (let i = 0; i < count; i++) {
    const child = nested(parent, `execution:${i}`);
    refs.push(new WeakRef(child));
    await child[Symbol.asyncDispose]();
  }
  return refs;
}

describe("Owner", () => {
  it("run passes the owner's signal to the work", async () => {
    await using owner = new Owner("o");
    await expect(owner.run(async (signal) => signal)).resolves.toBe(owner.signal);
  });

  it("run after close rejects with OwnerClosed carrying the label", async () => {
    const owner = new Owner("session:s1");
    await owner[Symbol.asyncDispose]();
    const rejection = owner.run(async () => 1);
    await expect(rejection).rejects.toBeInstanceOf(OwnerClosed);
    await expect(rejection).rejects.toMatchObject({ label: "session:s1" });
  });

  it("run turns a synchronous throw into a rejection that is still tracked", async () => {
    await using owner = new Owner("o");
    await expect(
      owner.run(() => {
        throw new Error("sync");
      }),
    ).rejects.toThrow("sync");
  });

  it("dispose aborts the signal with OwnerClosed before waiting for in-flight work", async () => {
    const owner = new Owner("o", { graceMs: Infinity });
    const work = owner.run(untilAborted);
    await owner[Symbol.asyncDispose]();
    await expect(work).rejects.toBeInstanceOf(OwnerClosed);
    expect(owner.signal.aborted).toBe(true);
  });

  it("dispose waits for in-flight work to settle before releasing resources", async () => {
    const order: string[] = [];
    const owner = new Owner("o");
    owner.defer(() => void order.push("released"));
    void owner.run(async (signal) => {
      await untilAborted(signal).catch(() => tick(10));
      order.push("work settled");
    });
    await owner[Symbol.asyncDispose]();
    expect(order).toEqual(["work settled", "released"]);
  });

  it("dispose waits only up to grace, reports the unsettled count, then releases", async () => {
    const order: string[] = [];
    const owner = new Owner("o", {
      graceMs: 20,
      onFailure: (failure) => void order.push(JSON.stringify(failure)),
    });
    owner.defer(() => void order.push("released"));
    void owner.run(never);
    void owner.run(never);
    await owner[Symbol.asyncDispose]();
    expect(order).toEqual([JSON.stringify({ kind: "unsettled", count: 2 }), "released"]);
  });

  it("children close before the parent's resources, newest child first", async () => {
    const order: string[] = [];
    const parent = new Owner("parent");
    parent.defer(() => void order.push("parent resource A"));
    const first = nested(parent, "first");
    first.defer(() => void order.push("first resource"));
    parent.defer(() => void order.push("parent resource B"));
    const second = nested(parent, "second");
    second.defer(() => void order.push("second resource"));
    await parent[Symbol.asyncDispose]();
    expect(order).toEqual([
      "second resource",
      "first resource",
      "parent resource B",
      "parent resource A",
    ]);
  });

  it("closing the parent aborts a child's in-flight work", async () => {
    const parent = new Owner("parent");
    const work = nested(parent, "child").run(untilAborted);
    await parent[Symbol.asyncDispose]();
    await expect(work).rejects.toBeInstanceOf(OwnerClosed);
  });

  it("closing a child neither aborts nor closes the parent", async () => {
    await using parent = new Owner("parent");
    await nested(parent, "child")[Symbol.asyncDispose]();
    expect(parent.signal.aborted).toBe(false);
    await expect(parent.run(async () => "still open")).resolves.toBe("still open");
  });

  it("a closed child holds no listener on its long-lived parent and is collectable", async () => {
    const parent = new Owner("session");
    const refs = await openAndCloseChildren(parent, 20);
    expect(getEventListeners(parent.signal, "abort")).toHaveLength(0);
    await tick();
    collectGarbage();
    expect(refs.filter((ref) => ref.deref() !== undefined)).toHaveLength(0);
    await parent[Symbol.asyncDispose]();
  });

  it("a child of an owner whose parent signal is already aborted starts aborted", () => {
    const parentSignal = AbortSignal.abort("gone");
    const owner = new Owner("o", { parentSignal });
    expect(owner.signal.aborted).toBe(true);
    expect(owner.signal.reason).toBe("gone");
  });

  it("use() of a nested owner on a closed owner throws OwnerClosed", async () => {
    const owner = new Owner("o");
    await owner[Symbol.asyncDispose]();
    expect(() => nested(owner, "late")).toThrow(OwnerClosed);
  });

  it("a release that throws does not stop the other releases and is reported", async () => {
    const failures: OwnerFailure[] = [];
    const released: string[] = [];
    const boom = new Error("boom");
    const owner = new Owner("o", { onFailure: (f) => void failures.push(f) });
    owner.defer(() => void released.push("a"));
    owner.defer(() => {
      throw boom;
    });
    owner.defer(() => void released.push("c"));
    await expect(owner[Symbol.asyncDispose]()).rejects.toBe(boom);
    expect(released).toEqual(["c", "a"]);
    expect(failures).toEqual([{ kind: "release", cause: boom }]);
  });

  it("two failing releases aggregate as SuppressedError, newest failure on top", async () => {
    const first = new Error("first released");
    const second = new Error("second released");
    const owner = new Owner("o");
    owner.defer(() => {
      throw second;
    });
    owner.defer(() => {
      throw first;
    });
    const error = await owner[Symbol.asyncDispose]().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SuppressedError);
    expect(error).toMatchObject({ error: second, suppressed: first });
  });

  it("concurrent disposes share one close: nothing is released before in-flight work settles", async () => {
    const order: string[] = [];
    const owner = new Owner("o");
    owner.defer(() => void order.push("released"));
    void owner.run(async (signal) => {
      await untilAborted(signal).catch(() => tick(10));
      order.push("work settled");
    });
    await Promise.all([owner[Symbol.asyncDispose](), owner[Symbol.asyncDispose]()]);
    expect(order).toEqual(["work settled", "released"]);
  });

  it("use() releases Disposable and AsyncDisposable resources", async () => {
    const released: string[] = [];
    const owner = new Owner("o");
    owner.use({ [Symbol.dispose]: () => void released.push("sync") });
    owner.use({ [Symbol.asyncDispose]: async () => void released.push("async") });
    await owner[Symbol.asyncDispose]();
    expect(released).toEqual(["async", "sync"]);
  });
});
