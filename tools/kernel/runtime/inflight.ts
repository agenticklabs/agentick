export class InFlight {
  readonly #pending = new Set<Promise<unknown>>();

  get count(): number {
    return this.#pending.size;
  }

  track<T>(work: Promise<T>): Promise<T> {
    this.#pending.add(work);
    const forget = () => this.#pending.delete(work);
    work.then(forget, forget);
    return work;
  }

  /** Resolves with the number of tracked promises still unsettled after `graceMs`. */
  async settled(graceMs: number): Promise<number> {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<"expired">((resolve) => {
      if (graceMs !== Infinity) timer = setTimeout(resolve, graceMs, "expired");
    });
    try {
      while (this.#pending.size > 0) {
        const drained = Promise.allSettled([...this.#pending]).then(() => "drained" as const);
        if ((await Promise.race([drained, expired])) === "expired") break;
      }
      return this.#pending.size;
    } finally {
      clearTimeout(timer);
    }
  }
}
