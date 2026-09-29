/**
 * Wire-method augmentation — adds the `tasks/*` write rows to the spec
 * `WireMethods` seed. Split out from the server-bridge {@link ../augment.ts} so
 * the CLIENT subpath can type `tasks/cancel` WITHOUT loading the server-bridge
 * augmentations (the `session.tasks` handle issues
 * `client.transport.request("tasks/cancel", …)`).
 *
 * Pure type-only augmentation (zero runtime) — a browser bundle importing it as
 * a side effect pulls no server code. Mirrors `@agentick/knobs`'s
 * `wire-augment.ts`.
 */

export {};

declare global {
  namespace Agentick {
    interface WireMethods {
      /**
       * Cancel a running task by id — the tasks WRITE command (CQRS). The effect
       * (a terminal `cancelled` transition) returns as a `task-status` delta on
       * the channel and re-folds `session.tasks` (no response payload carries
       * state — state flows one way, through the channel).
       */
      "tasks/cancel": {
        params: { sessionId: string; taskId: string; reason?: string };
        result: null;
      };
    }
  }
}
