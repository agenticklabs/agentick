/**
 * Wire-method augmentation — adds the `state/*` rows to the spec `WireMethods`
 * seed. Split out from the server-bridge {@link ./augment.ts} so a future CLIENT
 * subpath (a `session.state` client handle) can type
 * `state/get` / `state/list` / `state/set` / `state/delete` WITHOUT loading the
 * server-bridge augmentations.
 *
 * Pure type-only augmentation (zero runtime) — a browser bundle importing it as
 * a side effect pulls no server code. Mirrors `@agentick/tasks`'s
 * `wire-augment.ts`.
 */

import type { StateListEntry } from "@agentick/spec";

export {};

declare global {
  namespace Agentick {
    interface WireMethods {
      /**
       * Read one value by key. `undefined`/absent read back the same (state
       * conflates absent and unset, distinguished only by `has` — not a wire verb).
       */
      "state/get": { params: { sessionId: string; key: string }; result: unknown };
      /** Every entry as `{ key, value }` (the family projection depth). */
      "state/list": { params: { sessionId: string }; result: readonly StateListEntry[] };
      /** Set a value through the harness's journaled Operation. */
      "state/set": { params: { sessionId: string; key: string; value: unknown }; result: null };
      /** Delete a key through the harness's journaled Operation. */
      "state/delete": { params: { sessionId: string; key: string }; result: null };
    }
  }
}
