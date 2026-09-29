/** @jsxRuntime automatic */
/**
 * `<Sandbox provider>` — spins a sandbox for the lifetime of its mount and
 * provides it to descendants (`useSandbox()`). The session's `SandboxBridge`
 * is installed whenever this package is imported, so no app config is needed.
 */

import * as React from "react";
import { useBridges, useData, useOnUnmount } from "@agentick/compiler-react";
import type { SandboxACL } from "@agentick/spec";
import type { SandboxCreateOptions, SandboxProvider } from "../contract.js";

import "../augment.js";
// Side-effect: pulls the `HookBridges.elicitation` module augmentation into
// the build program. This component reads `bridges.elicitation` below, and
// the main entry is React-free (so it can't carry this), so the /react
// build (which excludes tests) needs the augment loaded here — mirroring
// `mcp/src/integration/with-mcp.ts`.
import "@agentick/elicitation";
import type { SandboxBridge } from "../bridge.js";
import { aclOf, toCreateOptions } from "../create-options.js";
import { SandboxContext } from "./context.js";

export interface SandboxProps {
  /** Stable id for the sandbox within this session. Default: `"primary"`. */
  readonly id?: string;
  /** Provider that creates the sandbox handle. */
  readonly provider: SandboxProvider;
  /** Optional create-time options forwarded to the provider. */
  readonly workspace?: SandboxCreateOptions["workspace"];
  readonly mounts?: SandboxCreateOptions["mounts"];
  readonly allow?: SandboxACL & SandboxCreateOptions["allow"];
  readonly env?: SandboxCreateOptions["env"];
  readonly limits?: SandboxCreateOptions["limits"];
  /** What to do when a permission request times out. Default: "deny". */
  readonly onPermissionTimeout?: "allow-once" | "deny";
  readonly permissionTimeoutMs?: number;
  readonly children?: React.ReactNode;
}

export function Sandbox(props: SandboxProps): React.ReactElement {
  const bridges = useBridges();
  const sandboxBridge = bridges.sandbox as SandboxBridge | undefined;
  const elicitation = bridges.elicitation;
  const id = props.id ?? "primary";

  if (!sandboxBridge) {
    throw new Error(
      "<Sandbox> requires `bridges.sandbox`; the session installed no sandbox bridge.",
    );
  }
  if (!elicitation) {
    throw new Error(
      "<Sandbox> requires `bridges.elicitation`. The session must wire an " +
        "ElicitationHarness — the permission gate routes through it.",
    );
  }

  const harness = useData(`sandbox:${id}:${props.provider.name}`, () =>
    sandboxBridge.createHarness({
      sandboxId: id,
      provider: props.provider,
      options: toCreateOptions(props),
      elicitation,
      ...(props.allow !== undefined ? { acl: aclOf(props.allow) } : {}),
      ...(props.onPermissionTimeout !== undefined
        ? { permissionTimeoutDecision: props.onPermissionTimeout }
        : {}),
      ...(props.permissionTimeoutMs !== undefined
        ? { permissionTimeoutMs: props.permissionTimeoutMs }
        : {}),
    }),
  );

  useOnUnmount(async () => {
    await harness.destroy();
    sandboxBridge.unregister(id);
  });

  return <SandboxContext.Provider value={harness}>{props.children}</SandboxContext.Provider>;
}
