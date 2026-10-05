# Session-harness claims not ported

The kernel ports the loop-semantic claims of `packages/spec-conformance/src/session-harness.ts`.
These eight certify v2 API surfaces the kernel does not have:

- `snapshot() is the flush barrier: it resolves with no payload` — v2 checkpoint fan-out; kernel stores are written through per step, there is no flush.
- `genesis fans hydrate out over every CheckpointCapable bridge` — `CheckpointCapable` bridges are a v2 seam; kernel state is store reads.
- `snapshot() fans persist out, carrying the session scope` — same v2 checkpoint fan-out.
- `restore() fans hydrate out again, once per call` — same v2 checkpoint fan-out.
- `a rejected persist propagates out of snapshot()` — same v2 checkpoint fan-out.
- `applyExecutorResult reports one appended id` — v2 `StateApplicator` surface; the kernel loop writes the assistant entry itself while streaming.
- `applyToolResults reports one appended id per result` — v2 `StateApplicator` surface; the kernel loop appends held tool results after the entry seals.
- `returns a TickEndForwardDecision or undefined (loop default)` — v2 `notifyLifecycle`; the kernel's equivalent is the hookable `Execution.Tick` operation.
