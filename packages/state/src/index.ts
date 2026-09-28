/**
 * @agentick/state — StateHarness extraction (ADR 26 Step 3a).
 *
 * Private workspace package. Bundled into the `agentick` metapackage;
 * not published independently. Adopters consume `withState()` +
 * `StateHarness` via the metapackage.
 *
 * @see docs/proposals/v2/blueprint/26-harness-api-shape.md
 * @see docs/proposals/v2/blueprint/27-modular-built-ins.md
 */

// Side-effect import — registers the `bridges.state` slot on
// `HookBridges` via TypeScript module augmentation. Per ADR 27, every
// harness package owns its own slot declaration.
import "./augment.js";
// Side-effect import — merges the `state/*` rows into `WireMethods` (split out
// so a future client subpath can type them without server-bridge code).
import "./wire-augment.js";

export { StateHarness, type StateHarnessOptions } from "./harness.js";
export type { StateReader } from "./augment.js";
export type { StateHandle } from "./handle.js";
export { createHandlerState, type HandlerState } from "./handler-state.js";
export { withState, type WithStateOptions } from "./extension.js";
export {
  createStateStore,
  stateScope,
  stateStoreKey,
  type StateDefinition,
  type StateEntry,
  type StateStore,
  type StateStoreQuery,
} from "./store.js";
