import { Owner, type OwnerOptions } from "./owner.ts";

/**
 * Exit without failure: await every child, then release.
 * After `abort(reason)` or a child rejection: abort the rest, await them, release.
 * Dispose throws only a child's rejection; a block that calls `abort` throws its own error.
 */
export class Nursery implements AsyncDisposable {
  readonly #abort = new AbortController();
  readonly #owner: Owner;
  readonly #children: Promise<unknown>[] = [];
  #childFailure: { readonly reason: unknown } | undefined;

  constructor(label: string, options: OwnerOptions = {}) {
    const signals = [this.#abort.signal, options.parentSignal].filter((s) => s !== undefined);
    this.#owner = new Owner(label, { ...options, parentSignal: AbortSignal.any(signals) });
  }

  get signal(): AbortSignal {
    return this.#owner.signal;
  }

  spawn<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const child = this.#owner.run(fn);
    this.#children.push(child);
    child.catch((reason: unknown) => {
      if (!this.signal.aborted) this.#childFailure = { reason };
      this.abort(reason);
    });
    return child;
  }

  abort(reason: unknown): void {
    this.#abort.abort(reason);
  }

  settled(): Promise<PromiseSettledResult<unknown>[]> {
    return Promise.allSettled(this.#children);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    const aborted = new Promise<void>((resolve) =>
      this.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    let awaited = 0;
    while (awaited < this.#children.length && !this.signal.aborted) {
      const batch = this.#children.slice(awaited);
      awaited = this.#children.length;
      await Promise.race([Promise.allSettled(batch), aborted]);
    }
    await this.#owner[Symbol.asyncDispose]();
    if (this.#childFailure) throw this.#childFailure.reason;
  }
}

/**
 * A normal exit awaits children, then releases. A throw aborts children, awaits them, releases,
 * and rethrows the block's error unwrapped.
 */
export async function nursery<T>(
  label: string,
  block: (nursery: Nursery) => Promise<T>,
  options: OwnerOptions = {},
): Promise<T> {
  const n = new Nursery(label, options);
  let value: T;
  try {
    value = await block(n);
  } catch (error) {
    n.abort(error);
    await n[Symbol.asyncDispose]().catch(() => {});
    throw error;
  }
  await n[Symbol.asyncDispose]();
  return value;
}
