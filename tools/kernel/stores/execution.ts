export type StepResult =
  | { readonly status: "started"; readonly at: number }
  | { readonly status: "done"; readonly value: unknown; readonly at: number };

export interface ExecutionRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly status: "running" | "input_required" | "completed" | "failed" | "interrupted";
  readonly actor?: string;
  readonly tick: number;
  readonly steps: Readonly<Record<string, StepResult>>;
  readonly stopReason?: string;
  // TODO(kernel-2b): lease?: { host: string; until: number } — written on drive, checked on resume.
}

export interface ExecutionStore {
  get(id: string): Promise<ExecutionRecord | undefined>;
  put(record: ExecutionRecord): Promise<void>;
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
}
