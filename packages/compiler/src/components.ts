/**
 * The builders as agentick JSX components (`jsxImportSource: "agentick"`).
 */

import type { AsyncMiddleware } from "@agentick/runtime";
import type {
  AgentDeferred,
  AgentElement,
  AgentNodes,
  DispatchInput,
  DispatchResult,
  ExecuteInput,
  LanguageModelInput,
  LifecycleCustom,
  LifecycleError,
  LifecycleExecutionEnd,
  LifecycleExecutionStart,
  LifecycleModelGenerateEnd,
  LifecycleModelGenerateStart,
  LifecycleTickEnd,
  LifecycleTickStart,
  LifecycleToolEnd,
  LifecycleToolStart,
} from "@agentick/spec";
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
} from "./declarations.js";
import type { GuardFn, TreeInterceptorKind } from "./tree-interceptors.js";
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

interface HandlerProps<F> {
  readonly handler: F;
}

type Observes<E> = HandlerProps<(event: E) => void | Promise<void>>;

export function OnTickStart({ handler }: Observes<LifecycleTickStart>): AgentDeferred {
  return onTickStart(handler);
}

export function OnTickEnd({ handler }: Observes<LifecycleTickEnd>): AgentDeferred {
  return onTickEnd(handler);
}

export function OnExecutionStart({ handler }: Observes<LifecycleExecutionStart>): AgentDeferred {
  return onExecutionStart(handler);
}

export function OnExecutionEnd({ handler }: Observes<LifecycleExecutionEnd>): AgentDeferred {
  return onExecutionEnd(handler);
}

export function OnToolStart({ handler }: Observes<LifecycleToolStart>): AgentDeferred {
  return onToolStart(handler);
}

export function OnToolEnd({ handler }: Observes<LifecycleToolEnd>): AgentDeferred {
  return onToolEnd(handler);
}

export function OnModelGenerateStart({
  handler,
}: Observes<LifecycleModelGenerateStart>): AgentDeferred {
  return onModelGenerateStart(handler);
}

export function OnModelGenerateEnd({
  handler,
}: Observes<LifecycleModelGenerateEnd>): AgentDeferred {
  return onModelGenerateEnd(handler);
}

export function OnError({ handler }: Observes<LifecycleError>): AgentDeferred {
  return onError(handler);
}

export function OnLifecycleCustom({
  kind,
  handler,
}: Observes<LifecycleCustom> & { readonly kind: string }): AgentDeferred {
  return onLifecycleCustom(kind, handler);
}

export function GuardToolDispatch({
  handler,
}: HandlerProps<GuardFn<DispatchInput, DispatchResult>>): AgentDeferred {
  return guardToolDispatch(handler);
}

export function TransformToolDispatch({
  handler,
}: HandlerProps<AsyncMiddleware<DispatchInput, DispatchResult>>): AgentDeferred {
  return transformToolDispatch(handler);
}

export function TransformModelInput({
  handler,
}: HandlerProps<AsyncMiddleware<ExecuteInput<LanguageModelInput>, unknown>>): AgentDeferred {
  return transformModelInput(handler);
}

export function CommandInterceptor({
  command,
  kind,
  handler,
}: HandlerProps<GuardFn<unknown, unknown> | AsyncMiddleware<unknown, unknown>> & {
  readonly command: string;
  readonly kind: TreeInterceptorKind;
}): AgentDeferred {
  return commandInterceptor(command, kind, handler);
}
