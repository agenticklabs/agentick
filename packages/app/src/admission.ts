/**
 * Who may build a session now — the gate on the app's create and resume doors.
 *
 * Building a session (mounting its tree, rehydrating its stores) is the most expensive thing an app
 * does, and nothing bounds how many happen at once. A gateway restart showed what that costs: every
 * reconnecting client reopened its conversation, every reopen rebuilt one, and the process spent
 * itself on builds until it could not answer a health check. Admission queues builds instead.
 *
 * The harness asks at the call site; how many may run, and across what, is the host's policy. The
 * default {@link concurrencyLimit} counts one process. A cluster supplies its own over shared state
 * (`@agentick/cluster`), so the bound holds across every node behind one load balancer.
 *
 * Spawns are never gated: a parent building inside a slot may wait on a child, and gating the child
 * would deadlock the two.
 */
export interface SessionAdmission {
  /** Resolves once a build may start; call the returned release exactly once when it ends. */
  acquire(request: SessionAdmissionRequest): Promise<() => void>;
}

export interface SessionAdmissionRequest {
  readonly sessionId?: string;
  /** `resume` rebuilds a durable record; `create` builds a session the app has never held. */
  readonly door: "create" | "resume";
}

/** At most `limit` builds at once in this process; the rest wait in arrival order. */
export function concurrencyLimit(limit: number): SessionAdmission {
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError(`concurrencyLimit needs a positive integer, got ${limit}`);
  let running = 0;
  const waiting: (() => void)[] = [];
  const release = (): void => {
    const next = waiting.shift();
    if (next !== undefined) next();
    else running -= 1;
  };
  return {
    acquire: () => {
      if (running < limit) {
        running += 1;
        return Promise.resolve(once(release));
      }
      return new Promise((resolve) => waiting.push(() => resolve(once(release))));
    },
  };
}

function once(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}
