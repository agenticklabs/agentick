import { defineConnector, type ConnectorContext } from "../connector/connector.ts";

export interface ScheduledEntry {
  readonly id: string;
  readonly dueAt: number;
  readonly sessionId: string;
  readonly op: string;
  readonly input: unknown;
  /** The authority the delivery acts with: whoever scheduled it. */
  readonly principal?: string;
}

export interface SchedulerStore {
  /** Idempotent by id: scheduling an id again replaces its entry. */
  schedule(entry: ScheduledEntry): Promise<void>;
  /** Entries with `dueAt <= now`, earliest first. `due(Infinity)` is every entry. */
  due(now: number): Promise<readonly ScheduledEntry[]>;
  cancel(id: string): Promise<void>;
}

export class MemorySchedulerStore implements SchedulerStore {
  readonly #entries = new Map<string, ScheduledEntry>();

  async schedule(entry: ScheduledEntry): Promise<void> {
    this.#entries.set(entry.id, structuredClone(entry));
  }

  async due(now: number): Promise<readonly ScheduledEntry[]> {
    return [...this.#entries.values()]
      .filter((entry) => entry.dueAt <= now)
      .sort((a, b) => a.dueAt - b.dueAt)
      .map((entry) => structuredClone(entry));
  }

  async cancel(id: string): Promise<void> {
    this.#entries.delete(id);
  }
}

export type Scheduler = Pick<SchedulerStore, "schedule" | "cancel">;

/**
 * The clock as a connector: one timer per entry, re-armed from the store at start. A due entry
 * is taken from the store, then delivered through `inbound` with `source.scheduler`.
 */
export function schedulerConnector(store: SchedulerStore = new MemorySchedulerStore()) {
  const timers = new Map<string, NodeJS.Timeout>();
  let ctx: ConnectorContext | undefined;

  const arm = (entry: ScheduledEntry) => {
    if (!ctx) return;
    clearTimeout(timers.get(entry.id));
    const timer = setTimeout(
      () => (Date.now() < entry.dueAt ? arm(entry) : void fire()),
      Math.max(0, entry.dueAt - Date.now()),
    );
    timers.set(entry.id, timer.unref());
  };

  const fire = async () => {
    for (const entry of await store.due(Date.now())) {
      timers.delete(entry.id);
      await store.cancel(entry.id);
      const { id, dueAt, sessionId, op, input, principal } = entry;
      const message = { id: `${id}@${dueAt}`, sessionId, op, input };
      ctx
        ?.inbound(principal === undefined ? message : { ...message, principal })
        .catch((error: unknown) =>
          ctx?.log.warning({ msg: `scheduled ${op} not delivered`, id, error }),
        );
    }
  };

  return defineConnector({
    name: "scheduler",
    async start(context) {
      ctx = context;
      context.owner.defer(() => {
        ctx = undefined;
        for (const timer of timers.values()) clearTimeout(timer);
        timers.clear();
      });
      for (const entry of await store.due(Infinity)) arm(entry);
    },
    async schedule(entry: ScheduledEntry): Promise<void> {
      await store.schedule(entry);
      arm(entry);
    },
    async cancel(id: string): Promise<void> {
      clearTimeout(timers.get(id));
      timers.delete(id);
      await store.cancel(id);
    },
  });
}
