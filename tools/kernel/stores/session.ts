import type { ReadSet } from "./reads.ts";

export interface SessionRecord {
  readonly id: string;
  readonly principal?: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly currentExecutionId?: string;
}

export interface SessionStore {
  get(id: string, reads?: ReadSet): Promise<SessionRecord | undefined>;
  put(record: SessionRecord): Promise<void>;
}

export const sessionKey = (id: string): string => `session:${id}`;

export class MemorySessionStore implements SessionStore {
  readonly #records = new Map<string, SessionRecord>();

  async get(id: string, reads?: ReadSet): Promise<SessionRecord | undefined> {
    reads?.add(sessionKey(id));
    const record = this.#records.get(id);
    return record && structuredClone(record);
  }

  async put(record: SessionRecord): Promise<void> {
    this.#records.set(record.id, structuredClone(record));
  }
}
