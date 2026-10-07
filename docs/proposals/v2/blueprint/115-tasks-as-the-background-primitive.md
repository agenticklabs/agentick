# ADR 115 — Tasks are the background primitive: lazy promotion, ref delivery, detach, and sub-agents as tasks

**Status:** DRAFT 2026-09-23 (Fable, for Ryan — direction set in design conversation; sub-agents
are tasks, promotion is lazy, wake stays bounded).
**Builds on:** ADR 68 (persistent tasks: record as source of truth, executors, wake), ADR 70
(tool result currency), ADR 43 (unified tool handler ctx: `task` mode, Pattern A / Pattern B),
ADR 66 (`ctx.delegation`), ADR 100 (conversation branches: a worker is `internal`, a forked
worker `internal ∧ inherited`).

## TL;DR

1. **"Background" means one thing: the execution loop does not block on it.** The tick ends with
   a `task_ref` in the tool result instead of the result. Where the work runs (in-process, child
   process, remote MCP) and whether it outlives the session (`detached`) are separate axes that
   already have names. Nothing here adds a third meaning.
2. **A dispatch becomes a task lazily.** Every tool call is already addressable by `toolCallId`
   and held in the executor's in-flight table. It is promoted to a task only when something
   needs it to cross a tick: the caller asked for a ref, the handler asked for one, or a person
   detached it mid-wait. Nothing pays for a task record unless it is used.
3. **Sub-agents are tasks eagerly.** A delegated child run is submitted through `ctx.tasks` and
   the handler returns the handle. `background: true` returns the ref in that tick; otherwise the
   executor awaits it inline, and detach is available mid-wait through the same path as any
   other tool.
4. **Handles are members of the result currency.** A handler may return `TaskHandle`s anywhere
   in its content; the executor resolves each in place, ref or inline, per a hint on the handle.
   One handle is the special case; a fan-out is the general one.
5. **Completion is the wake, unchanged.** A backgrounded task's completion synthesises one turn
   carrying id, status and duration, never output; the model pulls the result with `task_await`
   / `task_get`. Sub-agents default `wake: true`. Delivery and wake are two separate facts.
6. **The client reconstructs the graph from what it already receives.** Streamed `tool_use` /
   `tool_result` (with `task_ref` blocks), the task store (owning session, and now
   `originCallId`), and the session store's lineage. No new event.

## Context

ADR 68 gave tasks a durable record, pluggable executors and a wake policy; ADR 43 gave a handler
two delivery patterns for a returned `TaskHandle`: A, the executor awaits it and returns the
result inline; B, the executor returns a `task_ref` block. Which pattern applies is decided by
the tool's declared `taskSupport` crossed with the caller's `task` option — never by the handler.
`task_list` / `task_get` / `task_await` / `task_cancel` exist as model tools. What is missing:

- A handler cannot ask for ref delivery, so a tool with a `background` input has no way to
  honour it short of declaring itself `taskSupport: "required"`, which flips every call.
- A person cannot stop waiting on a running tool call. The only verb over an in-flight dispatch
  is abort.
- A task record does not say which tool call made it; the session graph has `originCallId`, the
  task graph has only the owning session.
- The delegation capability (ADR 66 slot, `spawn` / `fork`) awaits the child inside the handler,
  so a sub-agent is invisible to `task_list` and cannot be backgrounded at all.
- One handle per result. A tool that starts several pieces of work has to serialise refs by hand.

## Decision

### 1. `originCallId` on the task scope (optional)

```ts
interface TaskScope {
  readonly sessionId?: string;
  readonly originCallId?: string; /* … */
}
```

Stamped by the executor when a task is submitted from inside a dispatch (`ctx.tasks.submit`
knows the dispatch), by the promotion in §3, and by delegation. Optional: a task submitted by
host code has no call. It is the same stamp sessions carry, so "everything this turn started" is
one query across both stores, and a sub-agent's task points at the same call its session does.
There is no parent-task column: the session tree is the lineage; a task is a handle onto it.

### 2. Handles in the result currency, with a delivery hint

```ts
// ADR 70 currency, widened: a TaskHandle may stand where a block may.
type ToolResultInput = string | readonly (ContentBlock | TaskHandle)[] | ToolResultEnvelope;

interface TaskHandle<T> { /* existing */ readonly deliver?: "ref" | "inline" }
taskRef(handle): TaskHandle    // marks deliver: "ref"; sugar in @agentick/spec/blocks
```

Resolution per handle, in order: the caller's `task` option when explicit (`"ref"` / `"inline"`,
pre-flight rules unchanged); else the handle's `deliver`; else the ADR 43 auto rule. Inline
handles are awaited concurrently and their content spliced in place; ref handles become
`task_ref` blocks in place. A single bare handle is the same rule over a one-element array, so
existing handlers are unchanged.

### 3. `tool:detach` — a person stops waiting, the dispatch is promoted

A new executor command, `tool:detach { toolCallId }`, exposed on the wire like `tool:abort`.

The in-flight entry gains a deferred. Pattern A's race (`handler result` vs `abort`) gains a
third contender, `detach`. When it wins:

1. If the handler had returned handles, they are the tasks: each inline handle is re-delivered
   as a ref; wake is set on.
2. If the handler returned a bare promise, the executor **promotes** it: submits the still-pending
   promise as a task's work, scope `{ sessionId, originCallId: toolCallId }`, wake on, and moves
   the dispatch's abort controller onto the task so `task_cancel` still reaches it. A promoted
   promise is cancellable only if its handler honoured `ctx.signal` — the rule handlers already
   follow.
3. The dispatch completes with the `task_ref` block(s). The journal records that terminal, so a
   replay agrees with what the model saw.

Detach is allowed on any in-flight dispatch, not only ones that returned handles: the point of
lazy promotion is that no handler has to cooperate. A detach after the dispatch settled is a
no-op that returns the settled state.

### 4. Delegation over tasks

`ctx.delegation.spawn` / `fork` submit the child run through `ctx.tasks`:

```ts
const handle = ctx.tasks.submit(() => runChild(), {
  scope: { sessionId: parent.id, originCallId },
  wake: input.wake ?? true,
  detached: input.detached ?? false,
  statusMessage: input.title,
});
return input.background ? taskRef(handle) : handle;
```

The two tools gain `background?: boolean` (default false) and `wake?: boolean` (default true).
`background: true` → the ref this tick; the parent's turn on completion is the wake; the answer
is read with `task_await`. `background: false` → the executor awaits inline; a person may detach.
The handle the program binding keeps is the task handle, so `send` (a follow-up into the child)
and `abort` map to the child session and `task_cancel` respectively. A sub-agent's lifetime is
bound to the parent session's close unless `detached`.

### 5. What the client does

Nothing new arrives. The running-tasks list and the execution graph fold from: streamed
`tool_use` (pending calls, with their ids), `tool_result` carrying `task_ref` blocks, the task
store (records with `scope.sessionId` and `originCallId`), and the session store (lineage,
`originCallId`). "Send to background" is a button that sends `tool:detach` with the `toolCallId`
the client already holds.

## Consequences

- Every long-running tool call becomes backgroundable by a person without handler cooperation;
  every sub-agent is listable, awaitable and cancellable as a task from the moment it starts.
- The model learns no new shape: a backgrounded call looks exactly like a Pattern B result.
- Tasks stop being an opt-in corner. They are what in-flight work becomes when it crosses a tick.

## Not decided here

- Progress from an inline-awaited task surfacing through the one progress grammar while the
  model waits (makes a long inline wait tolerable; makes detach informed). Follows naturally,
  separate change.
- A session-wide "background everything pending" verb. `tool:detach` per call is the primitive;
  a fan-out is the client's loop until a need appears.
- MCP parity for detach on a remote server's tasks.
