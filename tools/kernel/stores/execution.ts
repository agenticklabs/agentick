export type StepResult =
  | { readonly status: "started"; readonly at: number }
  | { readonly status: "parked"; readonly at: number }
  | { readonly status: "done"; readonly value: unknown; readonly at: number };

export interface Lease {
  readonly host: string;
  readonly until: number;
}

export interface AskRecord {
  readonly id: string;
  readonly kind: "elicit" | "confirm" | "client-tool";
  readonly address: { readonly principal?: string; readonly connectionId?: string };
  readonly status: "pending" | "answered" | "declined" | "abandoned";
  readonly request: Readonly<Record<string, unknown>>;
  readonly lingerUntil: number;
}

export interface ExecutionRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly status:
    | "running"
    | "input_required"
    | "completed"
    | "failed"
    | "interrupted"
    | "abandoned";
  readonly actor?: string;
  readonly source?: string;
  readonly tick: number;
  readonly steps: Readonly<Record<string, StepResult>>;
  readonly asks?: Readonly<Record<string, AskRecord>>;
  readonly lease?: Lease;
  readonly stopReason?: string;
  /** Bumped by every conditional write; the fencing token. */
  readonly revision?: number;
}

export interface ExecutionStore {
  get(id: string): Promise<ExecutionRecord | undefined>;
  put(record: ExecutionRecord): Promise<void>;
  /** Writes only if the stored revision is still `expected`; the stored record gets `expected + 1`. */
  putIf(record: ExecutionRecord, expected: number): Promise<boolean>;
}

export class MemoryExecutionStore implements ExecutionStore {
  readonly #records = new Map<string, ExecutionRecord>();

  async get(id: string): Promise<ExecutionRecord | undefined> {
    const record = this.#records.get(id);
    return record && structuredClone(record);
  }

  async put(record: ExecutionRecord): Promise<void> {
    this.#records.set(record.id, structuredClone(record));
  }

  async putIf(record: ExecutionRecord, expected: number): Promise<boolean> {
    if ((this.#records.get(record.id)?.revision ?? 0) !== expected) return false;
    this.#records.set(record.id, structuredClone({ ...record, revision: expected + 1 }));
    return true;
  }
}
