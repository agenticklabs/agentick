/**
 * The `delegation` capability group — derive a worker to offload work so it
 * doesn't fill the parent's context: `spawn` (fresh context) and `fork`
 * (inherits this conversation).
 *
 * Importing this module loads the `ctx.delegation` augmentation as a side effect
 * (`./augment.js`). The app composes {@link delegationTools} into a session's tool
 * set explicitly (ADR 27, bundled-not-privileged) and registers
 * {@link delegationHandlers}; the ctx slot is wired per session by the app with
 * {@link createDelegation}.
 */

import "./augment.js";

import type { ToolHandler } from "@agentick/spec";
import { createToolGroup } from "@agentick/tool";

import { forkTool } from "./fork.tool.js";
import { spawnTool } from "./spawn.tool.js";

export const delegationTools = createToolGroup({
  name: "delegation",
  summary:
    "Derive a worker to offload work — hand a task to a sub-agent so it doesn't fill your context.",
  tools: [spawnTool, forkTool],
});

/** `handlerRef → handler` for the group, in the shape `createApp({ toolHandlers })` takes. */
export const delegationHandlers: ReadonlyMap<string, ToolHandler> = new Map(
  [spawnTool, forkTool].flatMap((t) =>
    t.declaration.handlerRef !== undefined && t.handler !== undefined
      ? [[t.declaration.handlerRef, t.handler] as const]
      : [],
  ),
);

export {
  createDelegation,
  UnknownDelegationAgentError,
  type Delegation,
  type DelegationHandle,
  type DelegationInput,
  type DelegationForkInput,
  type DelegationMeta,
  type DelegationOptions,
  type DelegationResult,
} from "./delegation.js";
export { spawnTool, SPAWN } from "./spawn.tool.js";
export { forkTool, FORK } from "./fork.tool.js";
