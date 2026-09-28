import type { AgentContext, AgentDeferred, AgentNodes, NodePosition } from "@agentick/spec";
import { deferred } from "@agentick/spec";

/** A component: what `component()` wraps and what agentick JSX calls for a capitalized tag. */
export type AgentComponent<P = unknown> = (
  props: P,
  ctx: AgentContext,
  position: NodePosition,
) => AgentNodes;

export type ComponentFactory<P> = [P] extends [void]
  ? (props?: { readonly key?: string }) => AgentDeferred
  : (props: P & { readonly key?: string }) => AgentDeferred;

const COMPONENT_FACTORY: unique symbol = Symbol.for("agentick.component-factory");

/**
 * A function of props and `ctx` that returns nodes. Calling the factory
 * returns a deferred node the compiler resolves with the render's `ctx`. A
 * component that uses `position` must be called with a `key`.
 *
 * @see docs/site/specs/render-rule.md §4
 */
export function component<P = void>(
  render: AgentComponent<P>,
  options: { readonly name?: string } = {},
): ComponentFactory<P> {
  const name = options.name ?? (render.name || "component");
  const factory = (input?: P & { readonly key?: string }): AgentDeferred => {
    const { key, props } = splitKey(input);
    return deferred(name, (ctx, position) => render(props as P, ctx, position), key);
  };
  return Object.assign(factory, { [COMPONENT_FACTORY]: true }) as ComponentFactory<P>;
}

export function isComponentFactory(value: unknown): value is (props: object) => AgentDeferred {
  return typeof value === "function" && COMPONENT_FACTORY in value;
}

function splitKey(input: unknown): { readonly key?: string; readonly props: unknown } {
  if (typeof input !== "object" || input === null || !("key" in input)) return { props: input };
  const { key, ...props } = input as { readonly key?: string };
  return key === undefined ? { props } : { key, props };
}
