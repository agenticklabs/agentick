/**
 * `StateHandle` — the user-facing surface of the state harness as
 * exposed on `session.state`.
 *
 * Subset of {@link StateHarnessProtocol}: hides `id`, `ready`, `close`,
 * snapshot import/export. Adopters get K/V get/set/has/delete + per-key
 * and global subscription.
 *
 * Structural subset of the harness protocol — no runtime wrapping.
 *
 * @see ./augment.ts (module augmentation onto `SessionHarnessProtocol`)
 */

import type { Unsubscribe } from "@agentick/spec";
import type { StateHarnessProtocol, StateListEntry } from "@agentick/spec";

export interface StateHandle {
  /** Current value at `key`, or undefined. */
  get(key: string): unknown;
  /** True iff a value exists at `key`. */
  has(key: string): boolean;
  /** Snapshot of every entry as `{ key, value }`. */
  list(): readonly StateListEntry[];
  /** Set a value through the harness's Operation envelope: `set({ key, value })` or `set(key, value)`. */
  set: StateHarnessProtocol["set"];
  /** Delete a key through the harness's Operation envelope: `delete({ key })` or `delete(key)`. */
  delete: StateHarnessProtocol["delete"];
  /** Write `fn(current)` at `key`; the read and the write are one step inside the op. */
  update: StateHarnessProtocol["update"];
  /** Notify when the value at `key` changes (including deletes). */
  subscribe(key: string, listener: () => void): Unsubscribe;
  /** Notify when ANY entry changes. */
  subscribeAll(listener: () => void): Unsubscribe;
}
