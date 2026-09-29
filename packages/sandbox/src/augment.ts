/**
 * Module augmentation — adds `bridges.sandbox` to `HookBridges`,
 * `sandbox` to `NamespaceSlots`, `ctx.sandbox` to
 * `ToolHandlerCtxExtensions`, AND `sandboxId` to `EventScopeExtensions`
 * — plus the runtime `registerNamespaceSlot("sandbox", …)` that lets
 * `createApp({ sandbox })` forward without importing this package.
 *
 * Adopters who import anything from `@agentick/sandbox` (or
 * `@agentick/sandbox/react`) bring the augmentations in, and
 * `createApp({ sandbox })` + `useBridges().sandbox` + `ctx.sandbox` +
 * `eventScope.sandboxId` are typed correctly. Adopters who don't, never
 * see the slot.
 *
 * `ctx.sandbox` carries the SAME `SandboxBridge` as
 * `bridges.sandbox` — the session-scoped registry, dispatch-resolved from
 * the live bridge rather than captured at render through the JSX `use:`
 * bag. A tool handler resolves the active `SandboxHarness` from it
 * (`activeSandbox(ctx.sandbox)`); see `tools.ts`. `useSandbox()`
 * (the React hook) remains for component/render use — it reads the
 * tree-nearest harness from Context.
 */

import { registerNamespaceSlot } from "@agentick/runtime";

import type { SandboxBridge } from "./bridge.js";
import type { SandboxDefinition } from "./definition.js";
import { withSandbox } from "./extension.js";

declare module "@agentick/spec" {
  interface HookBridges {
    readonly sandbox?: SandboxBridge;
  }

  /**
   * The top-level `sandbox` config slot:
   * `createApp({ sandbox: defineSandbox({ provider }) })`. Present iff an
   * adopter imports a sandbox package; sandbox stays an OPTIONAL install (a
   * slot is not the same as being bundled into the metapackage).
   */
  interface NamespaceSlots {
    readonly sandbox?: SandboxDefinition;
  }

  interface ToolHandlerCtxExtensions {
    /**
     * The session-scoped `SandboxBridge` — the same value as
     * `useBridges().sandbox`, resolved at dispatch. Handlers guard
     * (`ctx.sandbox?`) and pick a harness with `activeSandbox(ctx.sandbox)`.
     */
    readonly sandbox?: SandboxBridge;
  }

  interface EventScopeExtensions {
    /**
     * Sandbox runtime identifier. Populated by sandbox harness
     * operations so subscribers can filter events to a specific
     * sandbox via `app.events({ scope: { sandboxId: "X" } })`.
     */
    readonly sandboxId?: string;
  }
}

// ADR 93 — the RUNTIME half of the slot registration: `sandbox` is a
// namespace-config key the app forwards, minted through this package's own
// `withSandbox`, without the app importing this package. Omitted, it installs a
// provider-less bridge, so a `<Sandbox provider>` in the tree needs no config.
registerNamespaceSlot("sandbox", {
  toExtension: (value) => withSandbox(value as SandboxDefinition),
  defaultValue: {},
});
