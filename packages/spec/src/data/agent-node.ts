/**
 * Compiler-free agent nodes: what a function root and the node builders
 * return. `@agentick/compiler`'s `materialize` turns them into host instances.
 */

import type { AgentContext } from "../protocol/agent-context.js";
import type { Unsubscribe } from "../protocol/inbox.js";
import type { ContentBlock } from "./content-blocks.js";

export const AGENT_NODE: unique symbol = Symbol.for("agentick.node");

export type AgentFn<P = unknown> = (
  ctx: AgentContext,
  props: P,
) => AgentNodes | Promise<AgentNodes>;

export type AgentNodes =
  | AgentNode
  | BlockNode
  | string
  | number
  | null
  | undefined
  | false
  | readonly AgentNodes[];

export type AgentNode = AgentElement | AgentDeferred;

/** A content block placed where it lands; `key` keeps React elements (`key: string | null`) out. */
export type BlockNode = ContentBlock & { readonly key?: never };

/** A contributor intrinsic (`message`, `section`, `project`, `tool`, …) with props and children. */
export interface AgentElement {
  readonly [AGENT_NODE]: "element";
  readonly type: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children: readonly AgentNodes[];
}

/** A node resolved at render with the render's `ctx`; `name` labels errors and diagnostics. */
export interface AgentDeferred {
  readonly [AGENT_NODE]: "deferred";
  readonly key?: string;
  readonly name: string;
  resolve(ctx: AgentContext, position: NodePosition): AgentNodes;
}

/** Per-mount state retained under a deferred node's `key`. */
export interface NodePosition {
  keep<T>(create: () => T): T;
  onCommitOnce(attach: () => Unsubscribe): void;
}

export function element(
  type: string,
  props: Readonly<Record<string, unknown>>,
  ...children: AgentNodes[]
): AgentElement {
  return {
    [AGENT_NODE]: "element",
    type,
    props,
    children,
  };
}

export function deferred(
  name: string,
  resolve: AgentDeferred["resolve"],
  key?: string,
): AgentDeferred {
  return {
    [AGENT_NODE]: "deferred",
    name,
    resolve,
    ...(key !== undefined ? { key } : {}),
  };
}

export function isAgentNode(value: unknown): value is AgentNode {
  return typeof value === "object" && value !== null && AGENT_NODE in value;
}
