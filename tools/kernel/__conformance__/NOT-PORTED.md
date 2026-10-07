# Session-harness claims not ported

The kernel ports the loop-semantic claims of `packages/spec-conformance/src/session-harness.ts`.
These eight certify v2 API surfaces the kernel does not have. Re-examined in week 3: none is
loop-semantic under another name, so none is ported. Where the substance is pinned by a kernel
test, the test is named.

- `snapshot() is the flush barrier: it resolves with no payload` — v2 checkpoint fan-out; kernel stores are written through per step, there is no flush.
- `genesis fans hydrate out over every CheckpointCapable bridge` — `CheckpointCapable` bridges are a v2 seam; kernel state is store reads.
- `snapshot() fans persist out, carrying the session scope` — same v2 checkpoint fan-out.
- `restore() fans hydrate out again, once per call` — same v2 checkpoint fan-out.
- `a rejected persist propagates out of snapshot()` — same v2 checkpoint fan-out. The kernel analogue (a failing store write fails the drive, which a re-drive resumes) is pinned by `two-host resume`.
- `applyExecutorResult reports one appended id` — v2 `StateApplicator` surface; the kernel loop writes the assistant entry itself while streaming. Substance pinned by `writes the assistant entry once per tick` and `timeline writes: an assistant entry only when the output is non-empty`.
- `applyToolResults reports one appended id per result` — v2 `StateApplicator` surface; the kernel loop appends held tool results after the entry seals. Substance pinned by `results are appended only after the assistant entry seals, and in call order`.
- `returns a TickEndForwardDecision or undefined (loop default)` — v2 `notifyLifecycle`; the kernel's equivalent is the after-phase of the `Loop.Tick` operation's hooks, pinned by `a Loop.Tick hook setting stop: true after the tick ends the execution after that tick`.
