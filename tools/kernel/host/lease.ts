import { Session } from "../loop/lifecycle.ts";
import { AgentickError, registerAgentickError } from "../runtime/errors.ts";
import { ExecutionHandle, LeaseLost } from "../loop/step.ts";
import type { Scheduler } from "../scheduler/scheduler.ts";
import type { Stores } from "../stores/index.ts";

export interface LeaseHolder {
  readonly hostId: string;
  readonly leaseMs: number;
  readonly stores: Stores;
  readonly scheduler: Scheduler;
}

export class ExecutionNotFound extends AgentickError {
  readonly _tag = "ExecutionNotFound" as const;
  readonly executionId: string;
  constructor(args: { readonly executionId: string }) {
    super(`no execution ${args.executionId}`);
    this.executionId = args.executionId;
  }
}
registerAgentickError("ExecutionNotFound", ExecutionNotFound);

/** Another host holds the lease: the message belongs there (forwarding is the transport's job). */
export class LeaseHeld extends AgentickError {
  readonly _tag = "LeaseHeld" as const;
  readonly executionId: string;
  readonly holder: string;
  constructor(args: { readonly executionId: string; readonly holder: string }) {
    super(`${args.executionId} is leased to ${args.holder}`);
    this.executionId = args.executionId;
    this.holder = args.holder;
  }
}
registerAgentickError("LeaseHeld", LeaseHeld);

/** Takes the lease if it is free, expired or already this host's; the write is fenced like any other. */
export async function claim(holder: LeaseHolder, executionId: string): Promise<ExecutionHandle> {
  const record = await holder.stores.executions.get(executionId);
  if (!record) throw new ExecutionNotFound({ executionId });
  const held = record.lease;
  const now = Date.now();
  if (held && held.host !== holder.hostId && held.until > now) {
    throw new LeaseHeld({ executionId, holder: held.host });
  }
  const exec = new ExecutionHandle(holder.stores.executions, record);
  const until = now + holder.leaseMs;
  await exec.update({ lease: { host: holder.hostId, until } }).catch((error: unknown) => {
    if (!(error instanceof LeaseLost)) throw error;
    throw new LeaseHeld({ executionId, holder: "a concurrent claimant" });
  });
  await armExpiry(holder, record.sessionId, executionId, until);
  return exec;
}

/** The clock makes an expired lease claimable: its delivery is a `Session.Wake`. */
export const armExpiry = (
  holder: LeaseHolder,
  sessionId: string,
  executionId: string,
  until: number,
): Promise<void> =>
  holder.scheduler.schedule({
    id: `${executionId}:lease:${until}`,
    dueAt: until,
    sessionId,
    op: Session.Wake.name,
    input: { executionId },
  });
