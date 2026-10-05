import { InFlight } from "./inflight.ts";

export class OwnerClosed extends Error {
  override readonly name = "OwnerClosed";
  readonly label: string;
  constructor(label: string) {
    super(`owner closed: ${label}`);
    this.label = label;
  }
}

export type OwnerFailure =
  | { readonly kind: "unsettled"; readonly count: number }
  | { readonly kind: "release"; readonly cause: unknown };

export interface OwnerOptions {
  readonly graceMs?: number;
  readonly onFailure?: (failure: OwnerFailure) => void;
  readonly parentSignal?: AbortSignal;
}

export class Owner implements AsyncDisposable {
  readonly label: string;
  readonly #stack = new AsyncDisposableStack();
  readonly #abort = new AbortController();
  readonly #inflight = new InFlight();
  readonly #children = new Set<Owner>();
  readonly #options: OwnerOptions;
  #closing: Promise<void> | undefined;
  readonly #onParentAbort = () => this.#abort.abort(this.#options.parentSignal?.reason);

  constructor(label: string, options: OwnerOptions = {}) {
    this.label = label;
    this.#options = options;
    const parent = options.parentSignal;
    if (parent?.aborted) this.#abort.abort(parent.reason);
    parent?.addEventListener("abort", this.#onParentAbort, { once: true });
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  /** Released LIFO when this owner closes, after every open child. */
  use<T extends AsyncDisposable | Disposable>(resource: T): T {
    return this.#stack.use(resource);
  }

  defer(release: () => void | Promise<void>): void {
    this.#stack.defer(release);
  }

  /** Work this owner waits for, up to its grace period, before releasing anything. */
  async run<T>(fn: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
    if (this.signal.aborted) throw new OwnerClosed(this.label);
    return this.#inflight.track(Promise.try(fn, this.signal));
  }

  /** Closed before this owner's resources; forgotten by this owner once it closes itself. */
  child(label: string): Owner {
    if (this.signal.aborted) throw new OwnerClosed(this.label);
    const child = new Owner(label, { ...this.#options, parentSignal: this.signal });
    this.#children.add(child);
    child.defer(() => void this.#children.delete(child));
    return child;
  }

  [Symbol.asyncDispose](): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    this.#options.parentSignal?.removeEventListener("abort", this.#onParentAbort);
    this.#abort.abort(new OwnerClosed(this.label));
    const unsettled = await this.#inflight.settled(this.#options.graceMs ?? 5_000);
    if (unsettled > 0) this.#options.onFailure?.({ kind: "unsettled", count: unsettled });
    for (const child of this.#children) this.#stack.use(child);
    try {
      await this.#stack.disposeAsync();
    } catch (cause) {
      this.#options.onFailure?.({ kind: "release", cause });
      throw cause;
    }
  }
}
