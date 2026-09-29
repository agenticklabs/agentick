/**
 * `tasksHandle` — the client-side tasks resource handle, on the unified
 * `ClientHandle` contract, over a session and everything it spawned.
 *
 *   - CORE — `subscribe(cb)` (the zero-arg store contract) + `close()`.
 *   - {@link Enumerable} — `list()` / `get(taskId)` over {@link TaskView}s: each
 *     task's latest {@link TaskInfo}, the session that owns it, and its folded
 *     progress.
 *   - WRITE — `cancel(taskId, reason?)` over `tasks/cancel`.
 *
 * Both channels ride `{ kind: "session-tree" }`, because the agent that parks a
 * task is often a sub-agent whose channels are scoped to itself. A tree
 * subscription opens with one `task-status` snapshot per live member, so
 * snapshots MERGE rather than replace; the channel never retracts a task, so a
 * re-snapshot contradicts nobody. `task-progress` frames fold with
 * {@link foldProgress} keyed by `taskId`, which drops a frame that goes
 * backwards or rewrites an established total.
 *
 * `cancel` is fire-and-observe: the `cancelled` transition returns as a
 * `task-status` delta (CQRS — no local hand-patch).
 *
 * @verifiedBy packages/tasks/src/client/__tests__/tasks-handle.spec.ts
 * @verifiedBy packages/tasks/src/client/__tests__/tasks-tree.spec.ts
 * @verifiedBy packages/tasks/src/client/__tests__/tasks-handle.conformance.spec.ts
 */

import {
  foldProgress,
  liveStore,
  type ClientHandle,
  type Enumerable,
  type ProgressState,
  type ProgressStates,
} from "@agentick/client-core";
import type {
  ClientTransport,
  EventFrame,
  ProgressUpdate,
  SubscriptionScope,
  TaskInfo,
  Unsubscribe,
} from "@agentick/spec";
import { channelEventName, channelEventQuery } from "@agentick/spec";

import { TASK_PROGRESS_CHANNEL, TASK_STATUS_CHANNEL, type TaskStatusFrame } from "../channel.js";

/** Command client: the read (`subscribe`) surface PLUS `request` for the write. */
export interface TasksCommandClient {
  readonly transport: Pick<ClientTransport, "subscribe" | "request">;
}

/** One task as the client sees it: its latest state, its owner, its progress. */
export interface TaskView extends TaskInfo {
  /** The session that owns the task — the root or one of its descendants. */
  readonly sessionId: string;
  readonly progress: ProgressState | undefined;
}

/** A `task-progress` frame: the work function's `onProgress` payload plus its task. */
export interface TaskProgressFrame extends ProgressUpdate {
  readonly taskId: string;
}

export interface TasksHandle extends ClientHandle, Enumerable<TaskView> {
  /** Every task in the session tree, including those running before you connected. */
  list(): readonly TaskView[];
  get(taskId: string): TaskView | undefined;
  /**
   * Cancel a running task. Resolves once the gateway accepts it; the
   * `cancelled` transition returns on the view as a `task-status` delta.
   */
  cancel(taskId: string, reason?: string): Promise<void>;
  /** Tear down both channel subscriptions. */
  close(): void;
}

interface TasksFold {
  readonly owned: ReadonlyMap<string, { readonly info: TaskInfo; readonly sessionId: string }>;
  readonly progress: ProgressStates;
  readonly list: readonly TaskView[];
  readonly byId: ReadonlyMap<string, TaskView>;
}

function materialize(owned: TasksFold["owned"], progress: ProgressStates): TasksFold {
  const list = [...owned.values()].map(
    ({ info, sessionId }): TaskView => ({
      ...info,
      sessionId,
      progress: progress.get(info.taskId),
    }),
  );
  return { owned, progress, list, byId: new Map(list.map((task) => [task.taskId, task])) };
}

const STATUS_EVENT = channelEventName(TASK_STATUS_CHANNEL);
const PROGRESS_EVENT = channelEventName(TASK_PROGRESS_CHANNEL);

export function tasksHandle(client: TasksCommandClient, sessionId: string): TasksHandle {
  const scope: SubscriptionScope = { kind: "session-tree", id: sessionId };
  const subscriptions = [
    client.transport.subscribe(scope, channelEventQuery(TASK_STATUS_CHANNEL)),
    client.transport.subscribe(scope, channelEventQuery(TASK_PROGRESS_CHANNEL)),
  ];
  const store = liveStore<TasksFold, EventFrame>(materialize(new Map(), new Map()), () => {
    for (const subscription of new Set(subscriptions)) void subscription.close();
  });

  const foldStatus = (fold: TasksFold, frame: TaskStatusFrame, owner: string): TasksFold => {
    const owned = new Map(fold.owned);
    const tasks = "kind" in frame ? frame.tasks : [frame];
    for (const info of tasks) {
      owned.set(info.taskId, { info, sessionId: owned.get(info.taskId)?.sessionId ?? owner });
    }
    return materialize(owned, fold.progress);
  };

  const foldProgressFrame = (fold: TasksFold, frame: TaskProgressFrame): TasksFold => {
    const { taskId, ...update } = frame;
    const progress = foldProgress(fold.progress, { token: taskId, ...update });
    return progress === fold.progress ? fold : materialize(fold.owned, progress);
  };

  const fold = (frame: EventFrame) => {
    const { name, payload, scope: emitter } = frame.envelope;
    if (payload === undefined || payload === null) return;
    const current = store.get();
    const next =
      name === STATUS_EVENT
        ? foldStatus(current, payload as TaskStatusFrame, emitter.sessionId ?? sessionId)
        : name === PROGRESS_EVENT
          ? foldProgressFrame(current, payload as TaskProgressFrame)
          : current;
    if (next !== current) store.set(next, frame);
  };

  for (const subscription of new Set(subscriptions)) {
    void (async () => {
      for await (const frame of subscription) {
        if (store.closed) return;
        fold(frame);
      }
    })().catch(() => store.close());
  }

  return {
    list: () => store.get().list,
    get: (taskId) => store.get().byId.get(taskId),
    subscribe: (cb: () => void): Unsubscribe => store.subscribe(() => cb()),
    close: () => store.close(),
    cancel: async (taskId, reason) => {
      await client.transport.request("tasks/cancel", {
        sessionId,
        taskId,
        ...(reason !== undefined ? { reason } : {}),
      });
    },
  };
}
