import { FiberRef } from "effect";

/** JavaScript callbacks started through one owner that have not settled yet. */
export class InFlight {
  private readonly callbacks = new Set<Promise<void>>();

  hold(callback: Promise<unknown>): void {
    const settled = callback.then(
      () => {},
      () => {},
    );
    this.callbacks.add(settled);
    void settled.then(() => this.callbacks.delete(settled));
  }

  /** Resolves with the number of callbacks still unsettled when `graceMs` ran out: 0 if all settled. */
  async settled(graceMs: number): Promise<number> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const graceEnded = new Promise<"grace-ended">((resolve) => {
      if (Number.isFinite(graceMs)) timer = setTimeout(resolve, graceMs, "grace-ended");
    });
    try {
      while (this.callbacks.size > 0) {
        if ((await Promise.race([Promise.all(this.callbacks), graceEnded])) === "grace-ended") {
          return this.callbacks.size;
        }
      }
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Set on an owner's runtime, so `fromPromise` in any of its fibers reports to it. */
export const CurrentInFlight = FiberRef.unsafeMake<InFlight | undefined>(undefined);
