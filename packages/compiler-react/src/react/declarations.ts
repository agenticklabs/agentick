/**
 * The declaration builders from `@agentick/compiler` as React hooks and
 * components. A builder defines the capability once; `hookFrom` and
 * `componentFrom` are its React forms.
 */

import { createContext, useContext, useEffect, useRef } from "react";
import type { CommandRegistry } from "@agentick/runtime";
import type { LifecycleCustom } from "@agentick/spec";
import {
  commandInterceptor,
  declarationOf,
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
  type DeclarationTargets,
  type GuardDecision,
  type InterceptorOutput,
  type TreeInterceptorFn,
  type TreeInterceptorKind,
  type TreeObserver,
} from "@agentick/compiler";

export const DeclarationTargetsContext = createContext<DeclarationTargets | null>(null);
DeclarationTargetsContext.displayName = "AgentickDeclarationTargets";

function useDeclarationTargets(): DeclarationTargets {
  const targets = useContext(DeclarationTargetsContext);
  if (!targets) {
    throw new Error(
      "An observer or interceptor hook was called outside a compiler mount. " +
        "The compiler harness provides its targets on every render.",
    );
  }
  return targets;
}

/**
 * The React hook for a declaration builder. It registers on mount, unregisters
 * on unmount, re-registers when the declaration's signature changes (a new
 * custom kind or command), and always runs the latest render's handler.
 */
export function hookFrom<A extends unknown[]>(
  builder: (...args: A) => DeclarationNode,
): (...args: A) => void {
  return (...args) => {
    const targets = useDeclarationTargets();
    const declaration = declarationOf(builder(...args))!;
    const latest = useRef(declaration.handler);
    latest.current = declaration.handler;
    useEffect(
      () => declaration.attach(targets, () => latest.current),
      [targets, declaration.signature],
    );
  };
}

/** The React component for a declaration builder: `<OnToolEnd handler={…} />`, rendering nothing. */
export function componentFrom<H>(
  builder: (handler: H) => DeclarationNode,
): (props: { readonly handler: H }) => null {
  const useDeclaration = hookFrom(builder);
  return ({ handler }) => {
    useDeclaration(handler);
    return null;
  };
}

export const useOnTickStart = hookFrom(onTickStart);
export const useOnTickEnd = hookFrom(onTickEnd);
export const useOnExecutionStart = hookFrom(onExecutionStart);
export const useOnExecutionEnd = hookFrom(onExecutionEnd);
export const useOnToolStart = hookFrom(onToolStart);
export const useOnToolEnd = hookFrom(onToolEnd);
export const useOnModelGenerateStart = hookFrom(onModelGenerateStart);
export const useOnModelGenerateEnd = hookFrom(onModelGenerateEnd);
export const useOnError = hookFrom(onError);
export const useOnLifecycleCustom = hookFrom(onLifecycleCustom);
export const useGuardToolDispatch = hookFrom(guardToolDispatch);
export const useTransformToolDispatch = hookFrom(transformToolDispatch);
export const useTransformModelInput = hookFrom(transformModelInput);
export const useCommandInterceptor = hookFrom(commandInterceptor);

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
}): null {
  useOnLifecycleCustom(kind, handler);
  return null;
}

export function CommandInterceptor<
  K extends (keyof CommandRegistry & string) | (string & {}),
  T extends TreeInterceptorKind,
  const D extends GuardDecision<InterceptorOutput<K>>,
>({
  command,
  kind,
  handler,
}: {
  readonly command: K;
  readonly kind: T;
  readonly handler: TreeInterceptorFn<K, T, D>;
}): null {
  useCommandInterceptor(command, kind, handler);
  return null;
}
