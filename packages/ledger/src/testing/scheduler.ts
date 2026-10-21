import type { LedgerEnv } from "../engine.js";

/**
 * Releases one deferred step at a time, in seeded order, so a run is a function of its seed
 * (DESIGN.md concern 5). The clock moves one tick per step and by the slept time per sleep.
 */
export class Scheduler {
  clock = 0;
  readonly steps: string[] = [];
  private readonly queue: { label: string; run: () => Promise<void> }[] = [];

  constructor(readonly random: () => number) {}

  defer<T>(label: string, run: () => Promise<T> | T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        label,
        run: async () => {
          try {
            resolve(await run());
          } catch (error) {
            reject(error as Error);
          }
        },
      });
    });
  }

  get pending(): number {
    return this.queue.length;
  }

  /** Runs steps until `done` holds and nothing is queued, calling `between` before each step. */
  async drain(done: () => boolean, between?: () => void): Promise<void> {
    let idle = 0;
    while (!done() || this.queue.length > 0) {
      if (this.queue.length === 0) {
        if (++idle > 10_000) {
          throw new Error(
            `the simulation stalled; last steps:\n${this.steps.slice(-20).join("\n")}`,
          );
        }
        await Promise.resolve();
        continue;
      }
      idle = 0;
      between?.();
      const [step] = this.queue.splice(Math.floor(this.random() * this.queue.length), 1);
      this.clock += 1;
      this.steps.push(step!.label);
      await step!.run();
    }
  }
}

/** The engine's environment with the scheduler as its clock, timer and randomness. */
export function scheduledEnv(scheduler: Scheduler, random: () => number): Partial<LedgerEnv> {
  return {
    now: () => scheduler.clock,
    random,
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        void scheduler.defer(`sleep ${ms}`, () => {
          signal.removeEventListener("abort", onAbort);
          if (!signal.aborted) scheduler.clock += ms;
          resolve();
        });
      }),
  };
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
