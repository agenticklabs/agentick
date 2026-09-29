import { describe, expect, it, vi } from "vitest";
import type {
  EventFrame,
  EventQuery,
  SubscriptionScope,
  SubscriptionStream,
  TaskInfo,
  TaskStatus,
} from "@agentick/spec";
import { channelEventName } from "@agentick/spec";
import { foldProgress, type ProgressStates } from "@agentick/client-core";

import { TASK_PROGRESS_CHANNEL, TASK_STATUS_CHANNEL } from "../../channel.js";
import { taskBoard } from "../task-board.js";
import { tasksHandle, type TaskProgressFrame, type TaskView } from "../tasks-handle.js";

const info = (over: Partial<TaskInfo> & { taskId: string }): TaskInfo => ({
  status: "working" as TaskStatus,
  createdAt: 1_000,
  lastUpdatedAt: 1_000,
  ttl: null,
  ...over,
});

const progressOf = (...frames: readonly TaskProgressFrame[]): ProgressStates =>
  frames.reduce<ProgressStates>(
    (acc, { taskId, ...update }) => foldProgress(acc, { token: taskId, ...update }),
    new Map(),
  );

const view = (task: TaskInfo, progress: ProgressStates = new Map()): TaskView => ({
  ...task,
  sessionId: "s",
  progress: progress.get(task.taskId),
});

describe("taskBoard", () => {
  it("splits running from settled and orders by start time", () => {
    const board = taskBoard([
      view(info({ taskId: "b", createdAt: 2_000, status: "completed" })),
      view(info({ taskId: "a", createdAt: 1_000 })),
      view(info({ taskId: "c", createdAt: 3_000, status: "input_required" })),
    ]);
    expect(board.rows.map((row) => row.taskId)).toEqual(["a", "b", "c"]);
    expect(board.running.map((row) => row.taskId)).toEqual(["a", "c"]);
    expect(board.active).toBe(true);
  });

  it("is inactive once nothing is running", () => {
    const board = taskBoard(
      (["completed", "cancelled", "interrupted", "failed"] as const).map((status, i) =>
        view(info({ taskId: `t${i}`, status })),
      ),
    );
    expect(board.active).toBe(false);
    expect(board.rows).toHaveLength(4);
  });

  it("names a row by its status message, and by its id when it has none", () => {
    const [named, anonymous] = taskBoard([
      view(info({ taskId: "a", statusMessage: "report — retrieving" })),
      view(info({ taskId: "task:0123", createdAt: 2_000 })),
    ]).rows;
    expect(named!.label).toBe("report — retrieving");
    expect(anonymous!.label).toBe("task:0123");
  });

  it("reports a percentage only when the task published a usable denominator", () => {
    const percent = (frame: TaskProgressFrame) =>
      taskBoard([view(info({ taskId: "a" }), progressOf(frame))]).rows[0]!.percent;
    expect(percent({ taskId: "a", progress: 3, total: 4 })).toBe(75);
    expect(percent({ taskId: "a", progress: 3 })).toBeUndefined();
    expect(percent({ taskId: "a", progress: 0, total: 0 })).toBeUndefined();
  });

  it("shows a task past its own estimate as full", () => {
    const [row] = taskBoard([
      view(info({ taskId: "a" }), progressOf({ taskId: "a", progress: 7, total: 5 })),
    ]).rows;
    expect(row!.percent).toBe(100);
  });

  it("carries the progress frame's words and the failure's reason", () => {
    const [row] = taskBoard([
      view(
        info({ taskId: "a", statusMessage: "a report" }),
        progressOf({ taskId: "a", progress: 1, total: 2, message: "section 1 of 2" }),
      ),
    ]).rows;
    expect(row!.detail).toBe("section 1 of 2");

    const [failed] = taskBoard([
      view(
        info({
          taskId: "b",
          status: "failed",
          failure: { kind: "timeout", reason: "ttl expired" } as TaskInfo["failure"],
        }),
      ),
    ]).rows;
    expect(failed!.failure).toBe("ttl expired");
    expect(failed!.running).toBe(false);
  });

  it("a task blocked on an answer is running, and says so separately", () => {
    const [row] = taskBoard([view(info({ taskId: "a", status: "input_required" }))]).rows;
    expect(row!.running).toBe(true);
    expect(row!.blocked).toBe(true);
  });
});

type Scripted = {
  readonly channel: string;
  readonly payload: unknown;
  readonly sessionId?: string;
};

function scriptedClient(frames: readonly Scripted[]) {
  const subscribe = vi.fn((_scope: SubscriptionScope, query?: EventQuery): SubscriptionStream => {
    const name = query?.name && "exact" in query.name ? query.name.exact : undefined;
    const mine = frames.filter((frame) => channelEventName(frame.channel) === name);
    return {
      subscriptionId: `sub-${name}`,
      opened: Promise.resolve(),
      async close() {},
      async *[Symbol.asyncIterator]() {
        for (const frame of mine) {
          yield {
            cursor: "c",
            envelope: {
              name: channelEventName(frame.channel),
              scope: { sessionId: frame.sessionId ?? "root" },
              payload: frame.payload,
            },
          } as unknown as EventFrame;
        }
      },
    };
  });
  return {
    client: { transport: { subscribe, request: vi.fn() } } as never,
    subscribe,
  };
}

const progress = (payload: TaskProgressFrame): Scripted => ({
  channel: TASK_PROGRESS_CHANNEL,
  payload,
});
const status = (payload: unknown, sessionId?: string): Scripted => ({
  channel: TASK_STATUS_CHANNEL,
  payload,
  ...(sessionId !== undefined ? { sessionId } : {}),
});

describe("session.tasks progress", () => {
  it("subscribes to the session tree's task-progress channel", () => {
    const { client, subscribe } = scriptedClient([]);
    const handle = tasksHandle(client, "session:42");
    const call = subscribe.mock.calls.find(
      ([, query]) => query?.name && "exact" in query.name && query.name.exact.endsWith("progress"),
    );
    expect(call?.[0]).toEqual({ kind: "session-tree", id: "session:42" });
    expect(call?.[1]?.name).toEqual({ exact: "session:channel:task-progress" });
    handle.close();
  });

  it("folds frames by taskId into the classified state the renderer reads", async () => {
    const { client } = scriptedClient([
      status({ kind: "snapshot", tasks: [info({ taskId: "a" }), info({ taskId: "b" })] }),
      progress({ taskId: "a", progress: 1, total: 3 }),
      progress({ taskId: "b", progress: 0 }),
      progress({ taskId: "a", progress: 2, total: 3, message: "halfway" }),
    ]);
    const handle = tasksHandle(client, "s");
    await vi.waitFor(() => expect(handle.get("a")?.progress?.progress).toBe(2));
    expect(handle.get("a")?.progress).toEqual({
      kind: "determinate",
      fraction: 2 / 3,
      progress: 2,
      total: 3,
      message: "halfway",
    });
    expect(handle.get("b")?.progress).toEqual({ kind: "indeterminate", progress: 0 });
    handle.close();
  });

  it("drops a frame that goes backwards or rewrites an established total", async () => {
    const { client } = scriptedClient([
      status({ kind: "snapshot", tasks: [info({ taskId: "a" })] }),
      progress({ taskId: "a", progress: 5, total: 10, message: "halfway" }),
      progress({ taskId: "a", progress: 2, total: 10, message: "backwards" }),
      progress({ taskId: "a", progress: 6, total: 99, message: "rescaled" }),
    ]);
    const handle = tasksHandle(client, "s");
    await vi.waitFor(() => expect(handle.get("a")?.progress).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handle.get("a")?.progress).toEqual({
      kind: "determinate",
      fraction: 0.5,
      progress: 5,
      total: 10,
      message: "halfway",
    });
    handle.close();
  });
});

describe("session.tasks status", () => {
  it("subscribes to the session tree's task-status channel", () => {
    const { client, subscribe } = scriptedClient([]);
    const handle = tasksHandle(client, "session:42");
    const call = subscribe.mock.calls.find(
      ([, query]) => query?.name && "exact" in query.name && query.name.exact.endsWith("status"),
    );
    expect(call?.[0]).toEqual({ kind: "session-tree", id: "session:42" });
    expect(call?.[1]?.name).toEqual({ exact: "session:channel:task-status" });
    handle.close();
  });

  it("merges one snapshot per live member, each task carrying its owner's session id", async () => {
    const { client } = scriptedClient([
      status({ kind: "snapshot", tasks: [info({ taskId: "root-task" })] }, "root"),
      status(
        { kind: "snapshot", tasks: [info({ taskId: "child-task", statusMessage: "digging" })] },
        "child",
      ),
    ]);
    const handle = tasksHandle(client, "root");
    await vi.waitFor(() => expect(handle.list()).toHaveLength(2));
    expect(taskBoard(handle.list()).rows.map((row) => [row.label, row.sessionId])).toEqual([
      ["root-task", "root"],
      ["digging", "child"],
    ]);
    handle.close();
  });

  it("folds a live delta as one task's current state, latest wins", async () => {
    const { client } = scriptedClient([
      status({ kind: "snapshot", tasks: [info({ taskId: "a" })] }),
      status(info({ taskId: "a", status: "completed", statusMessage: "done" })),
      status(info({ taskId: "b", statusMessage: "started late" })),
    ]);
    const handle = tasksHandle(client, "s");
    await vi.waitFor(() => expect(handle.list()).toHaveLength(2));
    await vi.waitFor(() => expect(handle.get("a")?.status).toBe("completed"));
    const board = taskBoard(handle.list());
    expect(board.running.map((row) => row.taskId)).toEqual(["b"]);
    handle.close();
  });
});
