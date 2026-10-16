import type { Guarantees } from "../../contract.js";
import type { LedgerEnv } from "../../engine.js";
import { memory } from "../../memory.js";
import type { LedgerStore } from "../../store.js";

export const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
export const event = (text: string, type = "test.event") => ({ type, data: encode(text) });
export const any = (writeId: string, text = "a") => ({
  expect: "any" as const,
  entries: [event(text)],
  writeId,
});

/** A sleep that moves the clock 500 ms and returns at once: the 2 s deadline allows five attempts with four backoffs. */
export const fast = (): Partial<LedgerEnv> => {
  let t = 0;
  return { now: () => t, sleep: async () => void (t += 500) };
};

/** A store whose methods can be replaced per test. */
export const scripted = (
  overrides: Partial<LedgerStore>,
  base: LedgerStore = memory({ partitions: 4 }),
): LedgerStore =>
  Object.assign(
    Object.create(null),
    base,
    { [Symbol.asyncDispose]: base[Symbol.asyncDispose] },
    overrides,
  );

export const declaring = (
  guarantees: Partial<Guarantees>,
  base = memory({ partitions: 4 }),
): LedgerStore => scripted({ guarantees: { ...base.guarantees, ...guarantees } }, base);
