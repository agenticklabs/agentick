/**
 * Per-mount lifecycle dispatch: the compiler's half of the lifecycle
 * projection. The session's command-hook forwarders route each projected
 * event here (`dispatchLifecycle`); tree observers register against it.
 *
 * **Catch-up.** A handler that registers while a tick-start (or
 * execution-start) is active receives it once on registration, so a
 * component that mounts mid-tick does not miss the tick it mounted in.
 */

import type {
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
} from "@agentick/spec";
import { detachedInterceptorCtx, EMPTY_CONTEXT } from "@agentick/runtime";

/** The framework's lifecycle kinds; any other kind is a namespaced `LifecycleCustom`. */
export type LifecycleHandlerKind =
  | "tick-start"
  | "tick-end"
  | "execution-start"
  | "execution-end"
  | "tool-start"
  | "tool-end"
  | "model-generate-start"
  | "model-generate-end"
  | "error";

const HANDLER_KINDS: readonly LifecycleHandlerKind[] = [
  "tick-start",
  "tick-end",
  "execution-start",
  "execution-end",
  "tool-start",
  "tool-end",
  "model-generate-start",
  "model-generate-end",
  "error",
];

interface EventsByKind {
  "tick-start": LifecycleTickStart;
  "tick-end": LifecycleTickEnd;
  "execution-start": LifecycleExecutionStart;
  "execution-end": LifecycleExecutionEnd;
  "tool-start": LifecycleToolStart;
  "tool-end": LifecycleToolEnd;
  "model-generate-start": LifecycleModelGenerateStart;
  "model-generate-end": LifecycleModelGenerateEnd;
  error: LifecycleError;
}

/** The event a handler registered for `K` receives. */
export type LifecycleEventOf<K extends string> = K extends LifecycleHandlerKind
  ? EventsByKind[K]
  : LifecycleCustom;

export type LifecycleHandler<E extends LifecycleEvent = LifecycleEvent> = (
  event: E,
  operation: OperationCtx,
) => void | Promise<void>;

type CatchUpKind = "tick-start" | "execution-start";

const CATCH_UP_ENDED_BY: Readonly<Record<string, CatchUpKind>> = {
  "tick-end": "tick-start",
  "execution-end": "execution-start",
};

interface Active {
  readonly event: LifecycleEvent;
  readonly operation: OperationCtx;
  readonly fired: Set<LifecycleHandler>;
}

export class LifecycleDispatch {
  private readonly handlers = new Map<string, Set<LifecycleHandler>>();
  private readonly active = new Map<CatchUpKind, Active>();
  private readonly warnedUnhandledKinds = new Set<string>();

  register<K extends string>(kind: K, handler: LifecycleHandler<LifecycleEventOf<K>>): () => void {
    const wrapped = handler as LifecycleHandler;
    let set = this.handlers.get(kind);
    if (set === undefined) {
      set = new Set();
      this.handlers.set(kind, set);
    }
    set.add(wrapped);
    const active = this.active.get(kind as CatchUpKind);
    if (active !== undefined && !active.fired.has(wrapped)) {
      active.fired.add(wrapped);
      void this.invokeSafely(wrapped, active.event, active.operation);
    }
    return () => {
      this.handlers.get(kind)?.delete(wrapped);
      this.active.get(kind as CatchUpKind)?.fired.delete(wrapped);
    };
  }

  /** Invokes every handler for `event.kind`, serially. A throwing handler is logged, never propagated. */
  async dispatch(
    event: LifecycleEvent,
    operation: OperationCtx = detachedInterceptorCtx(EMPTY_CONTEXT),
  ): Promise<void> {
    const kind = event.kind;
    const ended = CATCH_UP_ENDED_BY[kind];
    if (ended !== undefined) this.active.delete(ended);
    const fired = new Set<LifecycleHandler>();
    if (isCatchUpKind(kind)) {
      this.active.set(kind, {
        event,
        operation,
        fired,
      });
    }
    const handlers = [...(this.handlers.get(kind) ?? [])];
    if (handlers.length === 0 && !isHandlerKind(kind)) this.warnUnhandled(kind);
    for (const handler of handlers) {
      fired.add(handler);
      await this.invokeSafely(handler, event, operation);
    }
  }

  /** Diagnostic: counts of registered handlers per framework kind. */
  counts(): Record<LifecycleHandlerKind, number> {
    return Object.fromEntries(
      HANDLER_KINDS.map((kind) => [kind, this.handlers.get(kind)?.size ?? 0]),
    ) as Record<LifecycleHandlerKind, number>;
  }

  clear(): void {
    this.handlers.clear();
    this.active.clear();
    this.warnedUnhandledKinds.clear();
  }

  /**
   * An observer that throws must not fail the run: tick-start and tick-end are
   * awaited in the `loop:tick` cascade, and the rest are fire-and-forget.
   */
  private async invokeSafely(
    handler: LifecycleHandler,
    event: LifecycleEvent,
    operation: OperationCtx,
  ): Promise<void> {
    try {
      await handler(event, operation);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `[@agentick/compiler] a lifecycle handler for "${event.kind}" threw; ` +
          `isolated so the run continues.`,
        err,
      );
    }
  }

  private warnUnhandled(kind: string): void {
    if (this.warnedUnhandledKinds.has(kind)) return;
    this.warnedUnhandledKinds.add(kind);
    // eslint-disable-next-line no-console
    console.warn(
      `[@agentick/compiler] LifecycleEvent kind "${kind}" dispatched with no registered ` +
        `handlers. Observe it with onLifecycleCustom("${kind}", handler).`,
    );
  }
}

function isCatchUpKind(kind: string): kind is CatchUpKind {
  return kind === "tick-start" || kind === "execution-start";
}

function isHandlerKind(kind: string): kind is LifecycleHandlerKind {
  return (HANDLER_KINDS as readonly string[]).includes(kind);
}
