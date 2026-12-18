/**
 * MCP tasks on a 2026-07-28 connection: the Tasks extension
 * (`io.modelcontextprotocol/tasks`, SEP-2663).
 *
 * The harness speaks the 2025-11-25 task wire to a legacy-era server and this to a
 * modern one. Both answer in the 2025 vocabulary its callers read (`Task`
 * snapshots, `notifications/tasks/status` events), so the task bridge and
 * `task_list` do not see the era.
 *
 * On this revision the server decides whether a call becomes a task, the client
 * polls `tasks/get` (the snapshot carries the result once `completed` and the
 * outstanding input requests while `input_required`) and answers input with
 * `tasks/update`. It has no `tasks/list`, and no per-task progress: a poll sees the
 * snapshot's `statusMessage` and nothing finer.
 */

import { omitUndefined } from "@agentick/utils";
import type {
  CallToolResult,
  InputResponse,
  InputResponses,
  Task,
} from "@modelcontextprotocol/client";
import type {
  DetailedTask,
  InputRequiredTask,
  Task as ExtensionTask,
  TasksClientExtension,
  TerminalTask,
} from "@modelcontextprotocol/client/ext/tasks";
import { CallToolResultSchema } from "@modelcontextprotocol/core";
import { McpRemoteTaskNonCompletedError } from "@agentick/spec";

/** The poll interval when the server suggests none, as the SDK's own `waitFor` defaults. */
const DEFAULT_POLL_MS = 1_000;

/** What following a task needs of the Tasks extension. */
export type TaskFollower = Pick<TasksClientExtension, "get" | "update" | "cancel">;

/**
 * Answers one request a task is waiting on, the way the client answers the same
 * request sent to it directly. `signal` fires when the caller gives up.
 */
export type FulfilInput = (
  request: { readonly method: string; readonly params?: Readonly<Record<string, unknown>> },
  signal: AbortSignal,
) => Promise<InputResponse>;

/** A 2026 task snapshot in the 2025 shape: `ttlMs` → `ttl`, `pollIntervalMs` → `pollInterval`. */
export function legacyTask(task: ExtensionTask): Task {
  return {
    taskId: task.taskId,
    status: task.status,
    ttl: task.ttlMs,
    createdAt: task.createdAt,
    lastUpdatedAt: task.lastUpdatedAt,
    ...omitUndefined({ pollInterval: task.pollIntervalMs, statusMessage: task.statusMessage }),
  };
}

/**
 * The task's snapshots until it settles, answering what it asks for on the way;
 * returns the settled snapshot. Polls at the interval the task suggests.
 *
 * When `signal` fires, the poll or the answer in progress stops, the task is
 * cancelled on the server (best effort), and the abort is what is thrown.
 */
export async function* followTask(
  tasks: TaskFollower,
  taskId: string,
  fulfil: FulfilInput,
  signal: AbortSignal,
): AsyncGenerator<DetailedTask, TerminalTask> {
  try {
    for (;;) {
      const task = await tasks.get(taskId, { signal });
      if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
        return task;
      }
      yield task;
      if (task.status === "input_required") await answer(tasks, task, fulfil, signal);
      else await sleep(task.pollIntervalMs ?? DEFAULT_POLL_MS, signal);
    }
  } catch (cause) {
    if (signal.aborted) void tasks.cancel(taskId).catch(() => undefined);
    throw cause;
  }
}

/** Every snapshot {@link followTask} sees, the settled one last. */
export async function* taskSnapshots(
  tasks: TaskFollower,
  taskId: string,
  fulfil: FulfilInput,
  signal: AbortSignal,
): AsyncGenerator<DetailedTask> {
  const follow = followTask(tasks, taskId, fulfil, signal);
  let step = await follow.next();
  while (!step.done) {
    yield step.value;
    step = await follow.next();
  }
  yield step.value;
}

/** Follow a task to its end and return its result; a task that did not complete throws. */
export async function settleTask(
  tasks: TaskFollower,
  taskId: string,
  fulfil: FulfilInput,
  signal: AbortSignal,
): Promise<CallToolResult> {
  const follow = followTask(tasks, taskId, fulfil, signal);
  let step = await follow.next();
  while (!step.done) step = await follow.next();
  return completedResult(step.value);
}

/** The result a `completed` snapshot carries; any other terminal status throws. */
export function completedResult(task: DetailedTask): CallToolResult {
  if (task.status === "completed") return CallToolResultSchema.parse(task.result);
  if (task.status === "failed" || task.status === "cancelled") {
    throw new McpRemoteTaskNonCompletedError({
      taskId: task.taskId,
      status: task.status,
      ...omitUndefined({
        statusMessage: task.status === "failed" ? task.error.message : task.statusMessage,
      }),
    });
  }
  throw new Error(`task ${task.taskId} has not finished (${task.status})`);
}

async function answer(
  tasks: TaskFollower,
  task: InputRequiredTask,
  fulfil: FulfilInput,
  signal: AbortSignal,
): Promise<void> {
  const responses: InputResponses = {};
  for (const [key, request] of Object.entries(task.inputRequests)) {
    responses[key] = await fulfil(request, signal);
  }
  await tasks.update(task.taskId, responses, { signal });
}

/** Wait `ms`, or until `signal` fires, rejecting with its reason. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
