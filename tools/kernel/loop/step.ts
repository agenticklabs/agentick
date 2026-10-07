import { AgentickError, registerAgentickError } from "../runtime/errors.ts";
import type { ExecutionRecord, ExecutionStore, StepResult } from "../stores/index.ts";

type RecordPatch = Partial<
  Pick<ExecutionRecord, "status" | "tick" | "stopReason" | "asks" | "steps" | "lease">
>;

export class LeaseLost extends AgentickError {
  readonly _tag = "LeaseLost" as const;
  readonly executionId: string;
  constructor(args: { readonly executionId: string }) {
    super(`another writer committed to ${args.executionId}; this host's lease is stale`);
    this.executionId = args.executionId;
  }
}
registerAgentickError("LeaseLost", LeaseLost);

/** A handler unwound to wait: for an answer (`ask`) or for the clock (`sleep`). Not a failure. */
export class Parked extends AgentickError {
  readonly _tag = "Parked" as const;
  readonly reason: "ask" | "sleep";
  constructor(args: { readonly reason: "ask" | "sleep" }) {
    super(`parked: ${args.reason}`);
    this.reason = args.reason;
  }
}
registerAgentickError("Parked", Parked);

/**
 * The live view of one execution record held under a lease. Every change is written through, in
 * order, conditional on the revision this handle last wrote: a write after another host claimed
 * the record fails with `LeaseLost`, and so does every write after it.
 */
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

  renew(ms: number): Promise<void> {
    const lease = this.#record.lease;
    return lease
      ? this.update({ lease: { host: lease.host, until: Date.now() + ms } })
      : this.#writes;
  }

  release(patch: RecordPatch = {}): Promise<void> {
    const { lease: _released, ...record } = { ...this.#record, ...patch };
    return this.#write(record);
  }

  #write(record: ExecutionRecord): Promise<void> {
    const expected = this.#record.revision ?? 0;
    this.#record = { ...record, revision: expected + 1 };
    this.#writes = this.#writes.then(async () => {
      if (!(await this.#store.putIf(record, expected)))
        throw new LeaseLost({ executionId: record.id });
    });
    return this.#writes;
  }
}

/**
 * Memoize-and-re-drive. A step found `started` was in flight when an earlier drive died:
 * `onOrphan` decides its value; without one, the step runs again. A step that parks is marked
 * `parked` and runs again on the next drive.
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
    try {
      value = await fn();
    } catch (error) {
      if (error instanceof Parked) await exec.setStep(id, { status: "parked", at: Date.now() });
      throw error;
    }
  }
  await exec.setStep(id, { status: "done", value, at: Date.now() });
  return value;
}
