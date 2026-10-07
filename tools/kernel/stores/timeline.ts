import type { SessionMessage, TimelineEntry } from "@agentick/spec";

export type { TimelineEntry };

export type Stored<T> = T & { readonly seq: number };
export type StoredEntry = Stored<TimelineEntry>;

export interface TimelineStore {
  /** Appends, or replaces the entry with the same message id or boundary executionId in place (keeping its seq). */
  put(sessionId: string, entry: TimelineEntry): Promise<StoredEntry>;
  read(sessionId: string): Promise<readonly StoredEntry[]>;
}

export const timelineKey = (sessionId: string): string => `timeline:${sessionId}`;

export const entryId = (entry: TimelineEntry): string =>
  entry.kind === "message" ? entry.message.id : entry.boundary.executionId;

const identity = (entry: TimelineEntry): string => `${entry.kind}:${entryId(entry)}`;

export const messageEntry = (message: Omit<SessionMessage, "ts">): TimelineEntry => ({
  kind: "message",
  message: { ...message, ts: Date.now() },
});

export class MemoryTimelineStore implements TimelineStore {
  readonly #logs = new Map<string, StoredEntry[]>();

  async put(sessionId: string, entry: TimelineEntry): Promise<StoredEntry> {
    const log = this.#logs.get(sessionId) ?? [];
    this.#logs.set(sessionId, log);
    const at = log.findIndex((stored) => identity(stored) === identity(entry));
    const stored = structuredClone({ ...entry, seq: at === -1 ? log.length : at });
    if (at === -1) log.push(stored);
    else log[at] = stored;
    return stored;
  }

  async read(sessionId: string): Promise<readonly StoredEntry[]> {
    return structuredClone(this.#logs.get(sessionId) ?? []);
  }
}
