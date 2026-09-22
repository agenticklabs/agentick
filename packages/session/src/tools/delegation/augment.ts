/**
 * Module augmentation — the `delegation` ctx slot (ADR 66). Loaded as a side
 * effect of importing the delegation tools. A tool handler reaches spawn/fork
 * through `ctx.delegation`, a curated projection of the session (never
 * `ctx.session`). The app fills the slot at the tool-executor construction site
 * with {@link createDelegation}, resolved at dispatch.
 */

import type { Delegation } from "./delegation.js";

declare module "@agentick/spec" {
  interface ToolHandlerCtxExtensions {
    /**
     * Spawn (fresh) / fork (inherited) workers over the session, curated.
     * Present iff the app wired it; handlers MUST guard (`ctx.delegation?`).
     */
    readonly delegation?: Delegation;
  }
}
