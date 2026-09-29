import type { AsyncMiddleware, CommandRegistry } from "@agentick/runtime";
import type {
  AgentDeferred,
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
  Unsubscribe,
} from "@agentick/spec";
import { deferred } from "@agentick/spec";

import type { CommandInterceptorRegistry } from "./command-interceptor-registry.js";
import type { LifecycleDispatch, LifecycleHandlerKind } from "./lifecycle-dispatch.js";
import {
  interceptorCommandTag,
  treeInterceptor,
  type GuardFn,
  type InterceptorInput,
  type InterceptorOutput,
  type TreeInterceptorKind,
} from "./tree-interceptors.js";

export interface DeclarationTargets {
  readonly lifecycle: LifecycleDispatch;
  readonly interceptors: CommandInterceptorRegistry;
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

export function declarationOf(node: unknown): Declaration | undefined {
  return typeof node === "object" && node !== null && DECLARATION in node
    ? (node as { [DECLARATION]: Declaration })[DECLARATION]
    : undefined;
}

function declare(name: string, declaration: Declaration): AgentDeferred {
  return Object.assign(
    deferred(name, () => null),
    { [DECLARATION]: declaration },
  );
}

type Observer<E> = (event: E) => void | Promise<void>;

function observer<E>(name: string, kind: LifecycleHandlerKind) {
  return (handler: Observer<E>): AgentDeferred =>
    declare(name, {
      signature: `lifecycle:${kind}`,
      handler,
      attach: ({ lifecycle }, latest) =>
        lifecycle.register(kind, (event) => (latest() as Observer<typeof event>)(event)),
    });
}

export const onTickStart = observer<LifecycleTickStart>("onTickStart", "tick-start");
export const onTickEnd = observer<LifecycleTickEnd>("onTickEnd", "tick-end");
export const onExecutionStart = observer<LifecycleExecutionStart>(
  "onExecutionStart",
  "execution-start",
);
export const onExecutionEnd = observer<LifecycleExecutionEnd>("onExecutionEnd", "execution-end");
export const onToolStart = observer<LifecycleToolStart>("onToolStart", "tool-start");
export const onToolEnd = observer<LifecycleToolEnd>("onToolEnd", "tool-end");
export const onModelGenerateStart = observer<LifecycleModelGenerateStart>(
  "onModelGenerateStart",
  "model-generate-start",
);
export const onModelGenerateEnd = observer<LifecycleModelGenerateEnd>(
  "onModelGenerateEnd",
  "model-generate-end",
);
export const onError = observer<LifecycleError>("onError", "error");

export function onLifecycleCustom(kind: string, handler: Observer<LifecycleCustom>): AgentDeferred {
  return declare("onLifecycleCustom", {
    signature: `custom:${kind}`,
    handler,
    attach: ({ lifecycle }, latest) =>
      lifecycle.registerCustom(kind, (event) =>
        (latest() as Observer<LifecycleCustom>)(event as LifecycleCustom),
      ),
  });
}

type AnyInterceptorFn = GuardFn<unknown, unknown> | AsyncMiddleware<unknown, unknown>;

function interceptorOn(
  name: string,
  commandNames: readonly string[],
  kind: TreeInterceptorKind,
  handler: AnyInterceptorFn,
): AgentDeferred {
  return declare(name, {
    signature: `${kind}:${commandNames.join(",")}`,
    handler,
    attach: ({ interceptors }, latest) => {
      const middleware = treeInterceptor(kind, latest as () => AnyInterceptorFn);
      const releases = commandNames.map((commandName) =>
        interceptors.register(interceptorCommandTag(commandName), middleware),
      );
      return () => {
        for (const release of releases) release();
      };
    },
  });
}

/** A `guard` on `commandName`: admits, vetoes, defers or replaces the op from render state. */
export function commandInterceptor<K extends keyof CommandRegistry & string>(
  commandName: K,
  kind: "guard",
  decide: GuardFn<InterceptorInput<K>, InterceptorOutput<K>>,
): AgentDeferred;
/** A `transform` on `commandName`: in-path middleware around the op body. */
export function commandInterceptor<K extends keyof CommandRegistry & string>(
  commandName: K,
  kind: "transform",
  fn: AsyncMiddleware<InterceptorInput<K>, InterceptorOutput<K>>,
): AgentDeferred;
export function commandInterceptor(
  commandName: string & {},
  kind: TreeInterceptorKind,
  fn: AnyInterceptorFn,
): AgentDeferred;
export function commandInterceptor(
  commandName: string,
  kind: TreeInterceptorKind,
  fn: AnyInterceptorFn,
): AgentDeferred {
  return interceptorOn("commandInterceptor", [commandName], kind, fn);
}

export function guardToolDispatch(decide: GuardFn<DispatchInput, DispatchResult>): AgentDeferred {
  return interceptorOn(
    "guardToolDispatch",
    ["tool:dispatch"],
    "guard",
    decide as GuardFn<unknown, unknown>,
  );
}

export function transformToolDispatch(
  fn: AsyncMiddleware<DispatchInput, DispatchResult>,
): AgentDeferred {
  return interceptorOn(
    "transformToolDispatch",
    ["tool:dispatch"],
    "transform",
    fn as AsyncMiddleware<unknown, unknown>,
  );
}

/** Both model-call commands: the streaming and the non-streaming tick. */
export function transformModelInput(
  fn: AsyncMiddleware<ExecuteInput<LanguageModelInput>, unknown>,
): AgentDeferred {
  return interceptorOn(
    "transformModelInput",
    ["model:generate", "model:generate_stream"],
    "transform",
    fn as AsyncMiddleware<unknown, unknown>,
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
