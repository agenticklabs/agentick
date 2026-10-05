import type { Bus } from "../runtime/context.ts";

export type TopicFilter = string | ((topic: string) => boolean);

interface Subscription {
  readonly matches: (topic: string) => boolean;
  readonly deliver: (payload: unknown, topic: string) => void;
}

/** Synchronous, in-order fan-out to the subscribers present at publish time. */
export class MemoryBus implements Bus {
  readonly #subscriptions = new Set<Subscription>();

  publish(topic: string, payload: unknown): void {
    for (const subscription of [...this.#subscriptions]) {
      if (subscription.matches(topic)) subscription.deliver(payload, topic);
    }
  }

  publishBatch(events: Iterable<readonly [topic: string, payload: unknown]>): void {
    for (const [topic, payload] of events) this.publish(topic, payload);
  }

  subscribe<T = unknown>(filter: TopicFilter, fn: (payload: T, topic: string) => void): Disposable {
    const subscription: Subscription = {
      matches: typeof filter === "string" ? (topic) => topic === filter : filter,
      deliver: fn as Subscription["deliver"],
    };
    this.#subscriptions.add(subscription);
    return { [Symbol.dispose]: () => void this.#subscriptions.delete(subscription) };
  }

  hasSubscriberFor(topic: string): boolean {
    return [...this.#subscriptions].some((subscription) => subscription.matches(topic));
  }
}
