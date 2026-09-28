/**
 * agentick's JSX runtime: JSX to agent nodes, no React.
 *
 * @see docs/site/specs/jsx-runtime.md
 */

import type { AgentNode, AgentNodes } from "@agentick/spec";
import { deferred, element } from "@agentick/spec";

import { isComponentFactory, type AgentComponent } from "../component.js";
import type { AgentIntrinsicElements } from "./intrinsics.js";

type JsxProps = Readonly<Record<string, unknown>> & { readonly children?: unknown };

export function jsx(
  type: string | AgentComponent<never>,
  props: JsxProps,
  key?: string,
): AgentNode {
  if (typeof type === "string") {
    const { children, ...rest } = props;
    return element(type, rest, children as AgentNodes);
  }
  if (isComponentFactory(type)) return type(key === undefined ? props : { ...props, key });
  const component = type as AgentComponent<JsxProps>;
  return deferred(
    component.name || "component",
    (ctx, position) => component(props, ctx, position),
    key,
  );
}

export const jsxs = jsx;

export function Fragment({ children }: { readonly children?: AgentNodes }): AgentNodes {
  return children;
}

// oxlint-disable-next-line typescript/no-namespace
export declare namespace JSX {
  type Element = AgentNode;
  type ElementType = keyof IntrinsicElements | AgentComponent<any>;
  interface ElementChildrenAttribute {
    children: {};
  }
  interface IntrinsicAttributes {
    readonly key?: string;
  }
  type IntrinsicElements = AgentIntrinsicElements;
}
