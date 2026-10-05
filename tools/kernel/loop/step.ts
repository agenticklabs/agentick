import type { ExecutionRecord, ExecutionStore, StepResult } from "../stores/index.ts";

type RecordPatch = Partial<Pick<ExecutionRecord, "status" | "tick" | "stopReason">>;

/** The live view of one execution record; every change is written through, in order. */
export class ExecutionHandle {
  readonly #store: ExecutionStore;
  #record: ExecutionRecord;
  #writes: Promise<void> = Promise.resolve();

  constructor(store: ExecutionStore, record: ExecutionRecord) {
    this.#store = store;
    this.#record = record;
  }

  get id(): string {
    return this.#record.id;
  }

  get record(): ExecutionRecord {
    return this.#record;
  }

  update(patch: RecordPatch): Promise<void> {
    return this.#write({ ...this.#record, ...patch });
  }

  setStep(id: string, result: StepResult): Promise<void> {
    return this.#write({ ...this.#record, steps: { ...this.#record.steps, [id]: result } });
  }

  #write(record: ExecutionRecord): Promise<void> {
    this.#record = record;
    this.#writes = this.#writes.then(() => this.#store.put(this.#record));
    return this.#writes;
  }
}

/**
 * Memoize-and-re-drive. A step found `started` was in flight when an earlier drive died:
 * `onOrphan` decides its value; without one, the step runs again.
 */
export async function step<T>(
  exec: ExecutionHandle,
  id: string,
  fn: () => Promise<T>,
  onOrphan?: () => Promise<T>,
): Promise<T> {
  const prior = exec.record.steps[id];
  if (prior?.status === "done") return prior.value as T;
  let value: T;
  if (prior?.status === "started" && onOrphan) {
    value = await onOrphan();
  } else {
    await exec.setStep(id, { status: "started", at: Date.now() });
    value = await fn();
  }
  await exec.setStep(id, { status: "done", value, at: Date.now() });
  return value;
}
