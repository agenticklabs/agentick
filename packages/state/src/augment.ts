/**
 * Module augmentation — adds the state slot to four spec interfaces:
 *
 *   1. `HookBridges.state`              → full `StateHarnessProtocol`,
 *                                          for internal bridge plumbing.
 *   2. `SessionHarnessProtocol.state`   → curated user-facing handle,
 *                                          exposed at the top of every
 *                                          session.
 *   3. `ToolHandlerCtxExtensions.state` → `HandlerState`, a tool
 *                                          handler's `ctx.state`.
 *   4. `AgentContext.state`             → `StateReader`, a render's
 *                                          `ctx.state`.
 *
 * Each harness package augments the spec's empty seeds with its own slot.
 *
 * Loaded as a side effect when anything imports from `@agentick/state`.
 */

import { registerNamespaceSlot } from "@agentick/runtime";
import { omitUndefined } from "@agentick/utils";
import type { StateHarnessProtocol } from "@agentick/spec";
import type { StateHandle } from "./handle.js";
import { withHandlerState, type HandlerState } from "./handler-state.js";
import { createStateStore, type StateDefinition } from "./store.js";

/**
 * `ctx.state(key, initial)`: the stored value, or `initial` when the key is
 * absent. A render never writes it; tool handlers write through their own
 * `ctx.state`. A literal `initial` reads as its primitive type (`0` →
 * `number`); name a type explicitly to narrow it.
 */
export interface StateReader {
  (key: string, initial: boolean): boolean;
  (key: string, initial: number): number;
  (key: string, initial: string): string;
  <T>(key: string, initial: T): T;
}

declare module "@agentick/spec" {
  interface HookBridges {
    readonly state: StateHarnessProtocol;
  }

  /**
   * The top-level `state` config slot: `createApp({ state: { store } })`.
   * State is HOST-CONSTRUCTED (the session builds the harness for its required
   * bridge set), so the slot names the definition only.
   */
  interface NamespaceSlots {
    readonly state?: StateDefinition;
  }

  interface AgentContext {
    /** `useSessionState` in React. */
    readonly state: StateReader;
  }

  interface ToolHandlerCtxExtensions {
    /** The session's state store. Absent where no session backs the dispatch (the MCP server). */
    readonly state?: HandlerState;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface SessionHarnessProtocol<P> {
    /**
     * The session's adopter-stash state — get/set/has/delete/list,
     * plus per-key and global subscription. Not model-visible.
     */
    readonly state: StateHandle;
  }
}

// ADR 93 — the RUNTIME half of the slot registration. The `appScope` arm
// (checkpointing §4) is ONE default value store per APP: cells are partitioned
// by harness scope, so every session shares it without colliding, and an
// evicted session's values are still there when it is rebuilt. An adopter store
// (`createApp({ state: { store: pgStateStore } })`) wins. `toExtension` +
// `defaultValue` install `ctx.state` in every session.
registerNamespaceSlot("state", {
  toExtension: () => withHandlerState(),
  defaultValue: {},
  appScope: () => {
    const store = createStateStore();
    return (value) => ({ store, ...omitUndefined((value ?? {}) as object) });
  },
});
