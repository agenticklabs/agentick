/**
 * `@agentick/state/react` — React bindings for StateHarness.
 *
 * The React surface for a harness lives in its own /react subpath.
 */

// Side-effect import — registers the HookBridges.state slot.
import "../augment.js";

export { useSessionState, type SessionStateSetter } from "./use-session-state.js";
