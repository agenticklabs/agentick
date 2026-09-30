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

  async settled(): Promise<void> {
    while (this.callbacks.size > 0) await Promise.all(this.callbacks);
  }
}

/** Set on an owner's runtime, so `fromPromise` in any of its fibers reports to it. */
export const CurrentInFlight = FiberRef.unsafeMake<InFlight | undefined>(undefined);
