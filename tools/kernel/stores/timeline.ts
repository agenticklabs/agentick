import type { ContentBlock } from "../types/content.ts";
import type { ReadSet } from "./reads.ts";

export interface TimelineEntry {
  readonly id: string;
  readonly seq: number;
  readonly kind: "user" | "assistant" | "tool_result";
  readonly content: readonly ContentBlock[];
  readonly metadata: Readonly<Record<string, unknown>>;
}

export type TimelineDraft = Omit<TimelineEntry, "seq">;

export interface TimelineStore {
  /** Appends, or replaces the entry with the same id in place (keeping its seq). */
  put(sessionId: string, draft: TimelineDraft): Promise<TimelineEntry>;
  read(sessionId: string, reads?: ReadSet): Promise<readonly TimelineEntry[]>;
}

export const timelineKey = (sessionId: string): string => `timeline:${sessionId}`;

export class MemoryTimelineStore implements TimelineStore {
  readonly #logs = new Map<string, TimelineEntry[]>();

  async put(sessionId: string, draft: TimelineDraft): Promise<TimelineEntry> {
    const log = this.#logs.get(sessionId) ?? [];
    this.#logs.set(sessionId, log);
    const at = log.findIndex((entry) => entry.id === draft.id);
    const entry = structuredClone({ ...draft, seq: at === -1 ? log.length : at });
    if (at === -1) log.push(entry);
    else log[at] = entry;
    return entry;
  }

  async read(sessionId: string, reads?: ReadSet): Promise<readonly TimelineEntry[]> {
    reads?.add(timelineKey(sessionId));
    return structuredClone(this.#logs.get(sessionId) ?? []);
  }
}
