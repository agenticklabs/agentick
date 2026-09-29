import type { TaskStatus } from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";

import type { TaskView } from "./tasks-handle.js";

/** One background task, as a strip renders it. */
export interface TaskRow {
  readonly taskId: string;
  readonly sessionId: string;
  /** The task's `statusMessage`, or its id when it never set one. */
  readonly label: string;
  readonly status: TaskStatus;
  /** Not terminal: `working` or waiting on an answer. */
  readonly running: boolean;
  /** `input_required`: stopped until something is answered. */
  readonly blocked: boolean;
  /** 0–100, only when the task published a usable denominator. */
  readonly percent?: number;
  /** The latest progress frame's own words. */
  readonly detail?: string;
  /** Why it ended badly (`failed`, `interrupted`). */
  readonly failure?: string;
}

export interface TaskBoard {
  /** Every task, oldest first. */
  readonly rows: readonly TaskRow[];
  readonly running: readonly TaskRow[];
  readonly active: boolean;
}

const TERMINAL: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

/** Project `session.tasks.list()` as a board. Pure. */
export function taskBoard(tasks: readonly TaskView[]): TaskBoard {
  const rows = [...tasks].sort((a, b) => a.createdAt - b.createdAt).map(toRow);
  const running = rows.filter((task) => task.running);
  return { rows, running, active: running.length > 0 };
}

function toRow(task: TaskView): TaskRow {
  return {
    taskId: task.taskId,
    sessionId: task.sessionId,
    label: task.statusMessage ?? task.taskId,
    status: task.status,
    running: !TERMINAL.has(task.status),
    blocked: task.status === "input_required",
    ...omitUndefined({
      percent:
        task.progress?.kind === "determinate"
          ? Math.round(task.progress.fraction * 100)
          : undefined,
      detail: task.progress?.message,
      failure: task.failure?.reason,
    }),
  };
}
