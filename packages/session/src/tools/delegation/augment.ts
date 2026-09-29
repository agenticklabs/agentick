/**
 * Module augmentation — the `delegation` ctx slot. Loaded as a side
 * effect of importing the delegation tools. A tool handler reaches spawn/fork
 * through `ctx.delegation`, a curated projection of the session (never
 * `ctx.session`). `withDelegation` fills the slot, resolved at dispatch.
 */

import type { Delegation } from "./delegation.js";

declare module "@agentick/spec" {
  interface ToolHandlerCtxExtensions {
    /**
     * Spawn (fresh) / fork (inherited) workers over the session, curated.
     * Present iff `withDelegation` installed; handlers MUST guard (`ctx.delegation?`).
     */
    readonly delegation?: Delegation;
  }
}
