import type { CommandRegistry } from "@agentick/runtime";
import type {
  AgentDeferred,
  DispatchInput,
  DispatchResult,
  ExecuteInput,
  LanguageModelInput,
  LifecycleCustom,
  LifecycleError,
  LifecycleEvent,
  LifecycleExecutionEnd,
  LifecycleExecutionStart,
  LifecycleModelGenerateEnd,
  LifecycleModelGenerateStart,
  LifecycleTickEnd,
  LifecycleTickStart,
  LifecycleToolEnd,
  LifecycleToolStart,
  OperationCtx,
  TreeHandlerCtx,
  Unsubscribe,
} from "@agentick/spec";
import { deferred } from "@agentick/spec";

import type { CommandInterceptorRegistry } from "./command-interceptor-registry.js";
import type { LifecycleDispatch } from "./lifecycle-dispatch.js";
import {
  interceptorCommandTag,
  treeInterceptor,
  type AnyTreeInterceptorFn,
  type GuardDecision,
  type GuardFn,
  type InterceptorOutput,
  type TransformFn,
  type TreeInterceptorFn,
  type TreeInterceptorKind,
} from "./tree-interceptors.js";

/** Where a mount's declarations register, and how their handlers get `ctx`. */
export interface DeclarationTargets {
  readonly lifecycle: LifecycleDispatch;
  readonly interceptors: CommandInterceptorRegistry;
  /** The mount's agent context as of now, merged with `operation`. */
  handlerCtx(operation: OperationCtx): TreeHandlerCtx;
}

type AnyHandler = (...args: never[]) => unknown;

/** A lifecycle observer or in-path interceptor a render declares at its position. */
export interface Declaration {
  /** Two renders' declarations at one position are the same registration iff their signatures match. */
  readonly signature: string;
  readonly handler: AnyHandler;
  attach(targets: DeclarationTargets, latest: () => AnyHandler): Unsubscribe;
}

const DECLARATION: unique symbol = Symbol.for("agentick.declaration");

/** The node a declaration builder returns: exempt from placement, collected by position. */
export interface DeclarationNode extends AgentDeferred {
  readonly [DECLARATION]: Declaration;
}

export function declarationOf(node: unknown): Declaration | undefined {
  return typeof node === "object" && node !== null && DECLARATION in node
    ? (node as DeclarationNode)[DECLARATION]
    : undefined;
}

function declare(name: string, declaration: Declaration): DeclarationNode {
  return Object.assign(
    deferred(name, () => null),
    { [DECLARATION]: declaration },
  );
}

export type TreeObserver<E> = (event: E, ctx: TreeHandlerCtx) => void | Promise<void>;

/**
 * The builder for observers of `kind`: a framework kind, or a namespaced
 * `LifecycleCustom` kind an extension dispatches. `hookFrom` / `componentFrom`
 * turn it into a React hook and a component.
 */
export function defineObserver<E extends LifecycleEvent>(
  kind: E["kind"],
): (handler: TreeObserver<E>) => DeclarationNode {
  return (handler) =>
    declare(`on:${kind}`, {
      signature: `lifecycle:${kind}`,
      handler,
      attach: ({ lifecycle, handlerCtx }, latest) =>
        lifecycle.register(kind, (event, operation) =>
          (latest() as TreeObserver<LifecycleEvent>)(event, handlerCtx(operation)),
        ),
    });
}

export const onTickStart = defineObserver<LifecycleTickStart>("tick-start");
export const onTickEnd = defineObserver<LifecycleTickEnd>("tick-end");
export const onExecutionStart = defineObserver<LifecycleExecutionStart>("execution-start");
export const onExecutionEnd = defineObserver<LifecycleExecutionEnd>("execution-end");
export const onToolStart = defineObserver<LifecycleToolStart>("tool-start");
export const onToolEnd = defineObserver<LifecycleToolEnd>("tool-end");
export const onModelGenerateStart =
  defineObserver<LifecycleModelGenerateStart>("model-generate-start");
export const onModelGenerateEnd = defineObserver<LifecycleModelGenerateEnd>("model-generate-end");
export const onError = defineObserver<LifecycleError>("error");

export function onLifecycleCustom(
  kind: string,
  handler: TreeObserver<LifecycleCustom>,
): DeclarationNode {
  return defineObserver<LifecycleCustom>(kind)(handler);
}

function interceptorOn(
  name: string,
  commandNames: readonly string[],
  kind: TreeInterceptorKind,
  handler: AnyTreeInterceptorFn,
): DeclarationNode {
  return declare(name, {
    signature: `${kind}:${commandNames.join(",")}`,
    handler,
    attach: ({ interceptors, handlerCtx }, latest) => {
      const middleware = treeInterceptor(kind, latest as () => AnyTreeInterceptorFn, handlerCtx);
      const releases = commandNames.map((commandName) =>
        interceptors.register(interceptorCommandTag(commandName), middleware),
      );
      return () => {
        for (const release of releases) release();
      };
    },
  });
}

/**
 * A `guard` (admit, veto, defer or replace the op) or `transform` (middleware
 * around the op body) on `commandName`, typed from its `CommandRegistry` row.
 */
export function commandInterceptor<
  K extends (keyof CommandRegistry & string) | (string & {}),
  T extends TreeInterceptorKind,
  const D extends GuardDecision<InterceptorOutput<K>>,
>(commandName: K, kind: T, handler: TreeInterceptorFn<K, T, D>): DeclarationNode {
  return interceptorOn("commandInterceptor", [commandName], kind, handler as AnyTreeInterceptorFn);
}

export function guardToolDispatch<const D extends GuardDecision<DispatchResult>>(
  decide: GuardFn<DispatchInput, DispatchResult, D>,
): DeclarationNode {
  return interceptorOn(
    "guardToolDispatch",
    ["tool:dispatch"],
    "guard",
    decide as GuardFn<unknown, unknown>,
  );
}

export function transformToolDispatch(
  fn: TransformFn<DispatchInput, DispatchResult>,
): DeclarationNode {
  return interceptorOn(
    "transformToolDispatch",
    ["tool:dispatch"],
    "transform",
    fn as TransformFn<unknown, unknown>,
  );
}

/** Both model-call commands: the streaming and the non-streaming tick. */
export function transformModelInput(
  fn: TransformFn<ExecuteInput<LanguageModelInput>, unknown>,
): DeclarationNode {
  return interceptorOn(
    "transformModelInput",
    ["model:generate", "model:generate_stream"],
    "transform",
    fn as TransformFn<unknown, unknown>,
  );
}

interface Slot {
  readonly signature: string;
  handler: AnyHandler;
  readonly release: Unsubscribe;
}

/**
 * A mount's live declarations, keyed by structural position. `commit` makes the
 * registered set exactly the last render's: a kept position swaps in the new
 * closure, a new one registers, a vanished one releases.
 */
export class DeclarationTable {
  private readonly live = new Map<string, Slot>();

  constructor(private readonly targets: DeclarationTargets) {}

  get size(): number {
    return this.live.size;
  }

  commit(declared: ReadonlyMap<string, Declaration>): void {
    for (const [position, slot] of this.live) {
      if (declared.get(position)?.signature === slot.signature) continue;
      this.live.delete(position);
      slot.release();
    }
    for (const [position, declaration] of declared) {
      const kept = this.live.get(position);
      if (kept !== undefined) {
        kept.handler = declaration.handler;
        continue;
      }
      const slot: { signature: string; handler: AnyHandler; release?: Unsubscribe } = {
        signature: declaration.signature,
        handler: declaration.handler,
      };
      slot.release = declaration.attach(this.targets, () => slot.handler);
      this.live.set(position, slot as Slot);
    }
  }

  releaseAll(): void {
    const slots = [...this.live.values()];
    this.live.clear();
    for (const slot of slots) slot.release();
  }
}
