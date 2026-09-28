/**
 * React's JSX runtime with the agent intrinsics in scope. The functions are
 * React's, unchanged; only the `JSX` namespace differs.
 *
 * @see docs/site/specs/jsx-runtime.md §5
 */

import type { JSX as ReactJSX } from "react";

import type { AgentIntrinsicElements } from "./react/jsx-intrinsics.js";

export { jsx, jsxs, Fragment } from "react/jsx-runtime";

// oxlint-disable-next-line typescript/no-namespace
export declare namespace JSX {
  type ElementType = ReactJSX.ElementType;
  type Element = ReactJSX.Element;
  interface ElementClass extends ReactJSX.ElementClass {}
  interface ElementAttributesProperty extends ReactJSX.ElementAttributesProperty {}
  interface ElementChildrenAttribute extends ReactJSX.ElementChildrenAttribute {}
  type LibraryManagedAttributes<C, P> = ReactJSX.LibraryManagedAttributes<C, P>;
  interface IntrinsicAttributes extends ReactJSX.IntrinsicAttributes {}
  interface IntrinsicClassAttributes<T> extends ReactJSX.IntrinsicClassAttributes<T> {}
  interface IntrinsicElements extends ReactJSX.IntrinsicElements, AgentIntrinsicElements {}
}
