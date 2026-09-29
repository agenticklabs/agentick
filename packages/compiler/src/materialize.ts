/**
 * Agent nodes → host instances, and the per-mount table of state kept under
 * deferred nodes' keys.
 */

import type {
  AgentContext,
  AgentDeferred,
  AgentNodes,
  NodePosition,
  ReconcileDiagnostic,
  Unsubscribe,
} from "@agentick/spec";
import { AGENT_NODE, isContentBlock, MissingNodeKey } from "@agentick/spec";

import { declarationOf, type Declaration } from "./declarations.js";
import type { HostScope } from "./host/host-context.js";
import {
  createElementInstance,
  createTextInstance,
  type ElementInstance,
  type HostInstance,
} from "./host/host-instance.js";

export interface Materialized {
  readonly roots: readonly HostInstance[];
  readonly diagnostics: readonly ReconcileDiagnostic[];
  /** Keys of the deferred nodes this render resolved. */
  readonly touched: ReadonlySet<string>;
  /** Observers and interceptors, by structural position. */
  readonly declarations: ReadonlyMap<string, Declaration>;
}

const REACT_ELEMENT_TYPES = new Set([
  Symbol.for("react.transitional.element"),
  Symbol.for("react.element"),
]);

export function materialize(
  nodes: AgentNodes,
  ctx: AgentContext,
  positions: PositionTable,
  scope: HostScope,
  idPrefix: string,
): Materialized {
  const diagnostics: ReconcileDiagnostic[] = [];
  const touched = new Set<string>();
  const declarations = new Map<string, Declaration>();
  const roots: HostInstance[] = [];
  positions.discardPending();

  const append = (child: HostInstance, parent: ElementInstance | null): void => {
    if (parent === null) {
      roots.push(child);
      return;
    }
    child.parent = parent;
    parent.children.push(child);
  };

  const visit = (node: unknown, parent: ElementInstance | null, path: string): void => {
    if (node === null || node === undefined || node === false || node === "") return;
    if (Array.isArray(node)) {
      node.forEach((child, index) => visit(child, parent, `${path}.${index}`));
      return;
    }
    if (typeof node === "string" || typeof node === "number") {
      append(createTextInstance(String(node), { idPrefix }), parent);
      return;
    }
    const kind =
      typeof node === "object" ? (node as { [AGENT_NODE]?: unknown })[AGENT_NODE] : undefined;
    if (kind === "element") {
      const element = node as {
        type: string;
        props: Readonly<Record<string, unknown>>;
        children: readonly AgentNodes[];
      };
      const instance = createElementInstance(element.type, element.props, scope, { idPrefix });
      append(instance, parent);
      visit(element.children, instance, `${path}/${element.type}`);
      return;
    }
    if (isContentBlock(node) && !isReactElement(node)) {
      append(createElementInstance("content", { blocks: [node] }, scope, { idPrefix }), parent);
      return;
    }
    const declaration = declarationOf(node);
    if (declaration !== undefined) {
      declarations.set(path, declaration);
      return;
    }
    if (kind === "deferred") {
      const deferred = node as AgentDeferred;
      if (deferred.key !== undefined) touched.add(deferred.key);
      visit(
        deferred.resolve(ctx, positions.position(deferred)),
        parent,
        `${path}/${deferred.key ?? deferred.name}`,
      );
      return;
    }
    diagnostics.push(invalidNode(node));
  };

  visit(nodes, null, "");
  return {
    roots,
    diagnostics,
    touched,
    declarations,
  };
}

export const REACT_ELEMENT_FIX =
  "It is a React element: use `agentick/react`, or add `/** @jsxImportSource agentick */` to the file that builds it.";

export function isReactElement(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    REACT_ELEMENT_TYPES.has((value as { $$typeof?: symbol }).$$typeof as symbol)
  );
}

function invalidNode(node: unknown): ReconcileDiagnostic {
  return {
    severity: "error",
    code: "INVALID_NODE",
    message: isReactElement(node)
      ? `A function root returned a node it cannot render. ${REACT_ELEMENT_FIX}`
      : `A function root returned ${describe(node)}, which is not a node; it was dropped.`,
  };
}

function describe(value: unknown): string {
  if (typeof value === "function") return "a function";
  if (typeof value === "object") return "an object";
  return `a ${typeof value} (${String(value)})`;
}

/**
 * State kept per mount under a deferred node's `key`. `keep` values and
 * attachments live while renders keep returning the key; a render without it
 * releases both.
 */
export class PositionTable {
  private readonly kept = new Map<string, unknown>();
  private readonly attached = new Map<string, Unsubscribe>();
  private readonly pending = new Map<string, () => Unsubscribe>();

  position(node: AgentDeferred): NodePosition {
    const key = node.key;
    if (key === undefined) {
      const missing = (): never => {
        throw new MissingNodeKey({ node: node.name });
      };
      return {
        keep: missing,
        onCommitOnce: missing,
      };
    }
    return {
      keep: <T>(create: () => T): T => {
        if (!this.kept.has(key)) this.kept.set(key, create());
        return this.kept.get(key) as T;
      },
      onCommitOnce: (attach) => {
        if (!this.attached.has(key)) this.pending.set(key, attach);
      },
    };
  }

  discardPending(): void {
    this.pending.clear();
  }

  commit(touched: ReadonlySet<string>): void {
    for (const [key, attach] of this.pending) {
      if (touched.has(key)) this.attached.set(key, attach());
    }
    this.pending.clear();
    for (const [key, release] of this.attached) {
      if (touched.has(key)) continue;
      this.attached.delete(key);
      release();
    }
    for (const key of this.kept.keys()) {
      if (!touched.has(key)) this.kept.delete(key);
    }
  }

  releaseAll(): void {
    this.pending.clear();
    this.kept.clear();
    const releases = [...this.attached.values()];
    this.attached.clear();
    for (const release of releases) release();
  }
}
