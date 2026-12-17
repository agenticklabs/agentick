/**
 * Type for the `bridges.mcp` slot exposed by `withMCP({ servers })`.
 *
 * Lookup by `serverId` returns the per-(session, server)
 * `McpClientHarness` directly — the single class owns the
 * connection-status FSM, lifecycle verbs, and the wire-level
 * operations. In-tree JSX consumers reach it via
 * `useBridges().mcp?.client("linear")` and call any of the verbs
 * (`connect` / `disconnect` / `reconnect` / `reauthenticate`) or
 * read `status` / subscribe via `onStatusChange`. Tool dispatch
 * goes through the canonical `session.tools.dispatch("<serverId>__<tool>", ...)`
 * path — no need to reach into the harness's wire ops directly.
 *
 * The `clients` array gives bulk access for surfaces that want to
 * enumerate (status dashboards, health UIs).
 */

import type { PlacementSource } from "@agentick/spec";

import type { McpClientHarness } from "./client/harness.js";

export interface McpHookBridge extends PlacementSource {
  /** Look up a client by server id. Returns undefined if not registered. */
  readonly client: (serverId: string) => McpClientHarness | undefined;
  /** The clients mounted now. Read it again after a sync: the set can change. */
  readonly clients: ReadonlyArray<McpClientHarness>;
  /**
   * Resolve this session's servers again and bring the mounts in line: new ids mount,
   * missing ids unmount (their tools, resources and prompts with them), ids still
   * answered are left alone. A fixed `servers` list makes this a no-op.
   */
  readonly sync: () => Promise<void>;
}
