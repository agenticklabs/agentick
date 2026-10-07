import { createLog, type Log, type LogLevel } from "@agentick/spec";

export const LOG_TOPIC = "signal:log";

export interface LogSignal {
  readonly address: string;
  readonly level: LogLevel;
  readonly data: unknown;
  readonly logger?: string;
}

const consoleFor = (level: LogLevel) =>
  level === "debug"
    ? console.debug
    : level === "info" || level === "notice"
      ? console.info
      : level === "warning"
        ? console.warn
        : console.error;

export type TopicFilter = string | ((topic: string) => boolean);

interface Subscription {
  readonly matches: (topic: string) => boolean;
  readonly deliver: (payload: unknown, topic: string) => void;
}

/** Publishes a `LogSignal` on `bus`; once `bus` is closed, writes to the console instead. */
export const busLog = (bus: BusNode, address: string): Log =>
  createLog((level, data, logger) => {
    if (bus.closed) return consoleFor(level)(`[${address}] ${level}`, data);
    bus.publish(LOG_TOPIC, { address, level, data, ...(logger ? { logger } : {}) });
  });

/**
 * One node of the bus tree. A publish reaches this node's subscribers, then its ancestors'
 * (fan-in); never a sibling's or a descendant's. Synchronous and in order. A closed node drops
 * its subscribers and every later publish.
 */
export class BusNode implements Disposable {
  readonly address: string;

  readonly #parent: BusNode | undefined;
  readonly #subscriptions = new Set<Subscription>();
  #closed = false;

  constructor(address: string, parent?: BusNode) {
    this.address = address;
    this.#parent = parent;
  }

  get closed(): boolean {
    return this.#closed;
  }

  attach(address: string): BusNode {
    return new BusNode(address, this);
  }

  publish(topic: string, payload: unknown): void {
    for (let node: BusNode | undefined = this; node && !node.#closed; node = node.#parent) {
      for (const subscription of [...node.#subscriptions]) {
        if (subscription.matches(topic)) subscription.deliver(payload, topic);
      }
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
    if (!this.#closed) this.#subscriptions.add(subscription);
    return { [Symbol.dispose]: () => void this.#subscriptions.delete(subscription) };
  }

  hasSubscriberFor(topic: string): boolean {
    return [...this.#subscriptions].some((subscription) => subscription.matches(topic));
  }

  [Symbol.dispose](): void {
    this.#closed = true;
    this.#subscriptions.clear();
  }
}
