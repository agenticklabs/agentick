/**
 * Module augmentation — registers the completions slot on FOUR spec interfaces
 * (each harness package owns its own slot declaration; the spec stays neutral):
 *
 *   1. `HookBridges.completions`            → render-time access.
 *   2. `NamespaceSlots.completions`         → `createApp({ completions })`.
 *   3. `SessionHarnessProtocol.completions` → adopter access
 *                                             (`session.completions.resolve(...)`).
 *   4. `ToolHandlerCtxExtensions.completions` → dispatch-resolved `ctx.completions`.
 *
 * Loaded as a side effect when anything imports from `@agentick/completions`.
 */

import { registerNamespaceSlot } from "@agentick/runtime";
import type { Completions } from "@agentick/spec";
import type { CompletionsConfig } from "./definition.js";
import { withCompletions } from "./extension.js";

// The `WireMethods` row (`completions/complete`) lives in its own type-only file
// so a browser bundle can type the verb without the server-bridge augmentations.
// Re-imported here for its side effect, so importing `@agentick/completions`
// contributes the row either way (the knobs precedent).
import "./wire-augment.js";

declare module "@agentick/spec" {
  interface HookBridges {
    /**
     * Present only when `withCompletions` is installed (an OPTIONAL extension,
     * uniform with `skills` / `prompts`) — consumers reading
     * `bridges.completions` must guard. The SessionHarness provides it through
     * the dynamic extension-bridge getter at runtime.
     */
    readonly completions?: Completions;
  }

  /**
   * The top-level `completions` config slot:
   * `createApp({ completions: defineCompletions({...}) })`. Accepts the
   * declarative-vs-live dichotomy: a DEFINITION (`{ sources }`, branded or the identical inline
   * bag) or a LIVE harness instance.
   *
   * Registered here, not in `@agentick/app` — the app package names no namespace
   * (built-ins are bundled, never privileged). The runtime half is the
   * `registerNamespaceSlot("completions", { toExtension })` side effect below.
   */
  interface NamespaceSlots {
    readonly completions?: CompletionsConfig;
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface SessionHarnessProtocol<P> {
    /**
     * The session's completion sources — register a resolver, enumerate the
     * completable names, resolve one. Present only when `withCompletions` is
     * installed; the dynamic `session.<name>` extension-bridge getter provides it
     * at runtime, so it is optional for the same reason `skills` / `prompts` are.
     */
    readonly completions?: Completions;
  }

  interface ToolHandlerCtxExtensions {
    /**
     * The session's completions harness — the dispatch-resolved ctx slot
     * a tool handler reads to resolve a named source itself
     * (`ctx.completions?.resolve("acme.jobs", { value })`). Present iff
     * `withCompletions()` is installed, so handlers MUST guard.
     */
    readonly completions?: Completions;
  }
}

// The RUNTIME half of the slot registration (the `NamespaceSlots`
// augmentation above is the type half). Tells the app that `completions` is a
// namespace-config key it should forward, without the app importing this package.
//
// Completions is EXTENSION-INSTALLED (there is no construction site until an
// extension runs), so it supplies the `toExtension` arm: `withCompletions`
// already accepts the definition-map | live-instance dichotomy, so the slot
// value passes straight through.
registerNamespaceSlot("completions", {
  toExtension: (value) => withCompletions(value as CompletionsConfig),
});
