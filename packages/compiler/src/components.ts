/**
 * The builders as agentick JSX components (`jsxImportSource: "agentick"`).
 */

import type { CommandRegistry } from "@agentick/runtime";
import type { AgentDeferred, AgentElement, AgentNodes, LifecycleCustom } from "@agentick/spec";
import { element } from "@agentick/spec";

import type { MessageProps } from "./collect/contributors/message.js";
import type { SectionProps } from "./collect/contributors/section.js";
import {
  commandInterceptor,
  guardToolDispatch,
  onError,
  onExecutionEnd,
  onExecutionStart,
  onLifecycleCustom,
  onModelGenerateEnd,
  onModelGenerateStart,
  onTickEnd,
  onTickStart,
  onToolEnd,
  onToolStart,
  transformModelInput,
  transformToolDispatch,
  type DeclarationNode,
  type TreeObserver,
} from "./declarations.js";
import type { TreeInterceptorFn, TreeInterceptorKind } from "./tree-interceptors.js";
import { assistant, grounding, model, section, system, user, type ModelOptions } from "./nodes.js";

interface ChildrenProps {
  readonly children?: AgentNodes;
}

export function System({ children }: ChildrenProps): AgentElement {
  return system(children);
}

export function User({ children }: ChildrenProps): AgentElement {
  return user(children);
}

export function Assistant({ children }: ChildrenProps): AgentElement {
  return assistant(children);
}

export function Grounding({ children }: ChildrenProps): AgentElement {
  return grounding(children);
}

export function Section({ children, ...options }: SectionProps & ChildrenProps): AgentElement {
  return section(options, children);
}

export function Message({ children, ...props }: MessageProps & ChildrenProps): AgentElement {
  return element("message", props, children);
}

export function Model(props: ModelOptions): AgentDeferred {
  return model(props);
}

/** The agentick JSX component for a declaration builder: `<OnToolEnd handler={…} />`. */
export function componentFrom<H>(
  builder: (handler: H) => DeclarationNode,
): (props: { readonly handler: H }) => DeclarationNode {
  return ({ handler }) => builder(handler);
}

export const OnTickStart = componentFrom(onTickStart);
export const OnTickEnd = componentFrom(onTickEnd);
export const OnExecutionStart = componentFrom(onExecutionStart);
export const OnExecutionEnd = componentFrom(onExecutionEnd);
export const OnToolStart = componentFrom(onToolStart);
export const OnToolEnd = componentFrom(onToolEnd);
export const OnModelGenerateStart = componentFrom(onModelGenerateStart);
export const OnModelGenerateEnd = componentFrom(onModelGenerateEnd);
export const OnError = componentFrom(onError);
export const GuardToolDispatch = componentFrom(guardToolDispatch);
export const TransformToolDispatch = componentFrom(transformToolDispatch);
export const TransformModelInput = componentFrom(transformModelInput);

export function OnLifecycleCustom({
  kind,
  handler,
}: {
  readonly kind: string;
  readonly handler: TreeObserver<LifecycleCustom>;
}): DeclarationNode {
  return onLifecycleCustom(kind, handler);
}

export function CommandInterceptor<
  K extends (keyof CommandRegistry & string) | (string & {}),
  T extends TreeInterceptorKind,
>({
  command,
  kind,
  handler,
}: {
  readonly command: K;
  readonly kind: T;
  readonly handler: TreeInterceptorFn<K, T>;
}): DeclarationNode {
  return commandInterceptor(command, kind, handler);
}
