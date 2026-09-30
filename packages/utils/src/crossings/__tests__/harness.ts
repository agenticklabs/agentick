import { Context, Effect, FiberRef, Layer } from "effect";
import { afterEach, beforeEach } from "vitest";
import { createLeakCheck, type LeakCheck } from "../../testing/leak-check.js";
import type { Carry } from "../carry.js";
import type { OwnerFailure } from "../errors.js";
import { createOwner, type Owner } from "../owner.js";

export class Greeting extends Context.Tag("crossings-test/Greeting")<Greeting, string>() {}

export const CurrentLabel = FiberRef.unsafeMake("none");

export const labelCarry: Carry<string> = {
  read: FiberRef.get(CurrentLabel),
  within: (label, effect) => Effect.locally(effect, CurrentLabel, label),
};

export interface OpenOptions<C> {
  readonly layer?: Layer.Layer<never>;
  readonly carry?: Carry<C>;
  readonly gracePeriodMs?: number;
}

export interface CrossingsHarness {
  readonly leaks: LeakCheck;
  readonly failures: OwnerFailure[];
  open<C = never>(options?: OpenOptions<C>): Promise<Owner<Greeting, C>>;
}

/** Every owner opened here is closed after the test, then the leak check runs. */
export function useCrossingsHarness(): CrossingsHarness {
  let owners: Array<{ close(): Promise<void>; whenClosed(): Promise<void> }> = [];
  const harness = {
    leaks: undefined as unknown as LeakCheck,
    failures: [] as OwnerFailure[],
    async open<C = never>({ layer = Layer.empty, carry, gracePeriodMs }: OpenOptions<C> = {}) {
      const owner = await createOwner<Greeting, C>({
        layer: Layer.mergeAll(harness.leaks.layer, layer, Layer.succeed(Greeting, "hello")),
        onFailure: (failure) => harness.failures.push(failure),
        ...(carry && { carry }),
        ...(gracePeriodMs !== undefined && { gracePeriodMs }),
      });
      owners.push(owner);
      return owner;
    },
  };
  beforeEach(() => {
    harness.leaks = createLeakCheck();
    harness.failures = [];
    owners = [];
  });
  afterEach(async () => {
    await Promise.all(owners.map((owner) => owner.close().then(() => owner.whenClosed())));
    await harness.leaks.assertNoLeaks();
  });
  return harness;
}

export async function within<A>(ms: number, promise: Promise<A>): Promise<A> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not settled within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
