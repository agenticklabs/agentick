/**
 * `run()` — one-shot execution (v1 parity, #171). The middle rung of
 * the ergonomics ladder:
 *
 *   generate({ model, messages })   — one model call, no tree, no loop
 *   run(<Agent/>, { model, ... })   — one EXECUTION: tree + loop + tools,
 *                                     nothing persists
 *   createApp + session             — persistent
 *
 * Spins up a temporary app + session, sends once, and tears everything
 * down when the execution settles. The returned handle is awaitable
 * three ways, mirroring v1:
 *
 * ```ts
 * const result = await run(<Agent />, { model: openai("gpt-4o"), messages }).result;
 *
 * const handle = await run(<Agent />, { model, messages });
 * for await (const event of handle.events()) render(event);
 *
 * for await (const event of run(<Agent />, { model, messages }).events()) render(event);
 * ```
 */

import type {
  SendMessageInput,
  SendResult,
  SessionExecutionHandle,
  StreamEvent,
  TimelineEntry,
} from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";

import { MemoryTimelineStore, type TimelineDefinition } from "@agentick/timeline";
import { generateId } from "@agentick/utils";

import type { AgentFn, CompilerFactory, CompilerProtocol } from "@agentick/spec";

import { createApp, type CreateAppOptions } from "./create-app.js";

/**
 * Options for {@link run}: everything `createApp` accepts plus the
 * send-level fields for the single execution.
 */
export interface RunOptions<P = unknown, R = AgentFn<P>> extends CreateAppOptions<P, R> {
  /** Messages queued for the single execution. */
  readonly messages?: ReadonlyArray<SendMessageInput>;
  /**
   * Seed the session's timeline before the run (#187) — the replay /
   * eval loop: a previous session's persisted log
   * (`snapshot().bridges.timeline.persisted`) goes in here verbatim.
   * Seeding pre-populates a store under the run's session id, so the ADR-93
   * genesis seam picks it up — seeding IS resuming.
   * Implemented as a pre-populated store handed to the ADR 49 hydration
   * path (no bespoke seeding machinery).
   */
  readonly history?: ReadonlyArray<TimelineEntry>;
  /** Component props for the run (SendInput.props). */
  readonly props?: P;
  /** Tick bound for the single execution. */
  readonly maxTicks?: number;
  /** Abort the in-flight execution (the app still tears down). */
  readonly signal?: AbortSignal;
}

/**
 * The value `run()` returns: a promise of the live
 * `SessionExecutionHandle`, augmented so `.result` and `.events()`
 * work without the intermediate `await` (v1 `ProcedurePromise`
 * ergonomics).
 */
export type RunHandle = Promise<SessionExecutionHandle> & {
  readonly result: Promise<SendResult>;
  events(): AsyncIterable<StreamEvent>;
};

/**
 * Execute an agent element once. Creates a temporary app + session,
 * sends, and auto-closes the app when the execution settles — stream
 * events are delivered during the execution, so iteration completes
 * before teardown.
 *
 * Note: breaking out of the `for await` early does NOT abort the run —
 * teardown is tied to the execution settling, not to iterator completion,
 * so the execution runs to completion and then tears down. To cancel
 * early, pass `signal`.
 */
export function run<P = unknown>(root: AgentFn<P>, options?: RunOptions<P>): RunHandle;
export function run<P = unknown, R = unknown>(
  root: R,
  options: RunOptions<P, R> & { readonly compiler: CompilerProtocol | CompilerFactory<R> },
): RunHandle;
export function run<P, R>(root: R, options: RunOptions<P, R> = {}): RunHandle {
  const { messages, props, maxTicks, signal, history, ...appOptions } = options;

  const handlePromise = (async (): Promise<SessionExecutionHandle> => {
    let finalOptions = appOptions as CreateAppOptions<P, R>;
    const sessionId = `run:${generateId()}`;
    if (history !== undefined && history.length > 0) {
      // Pre-populate a store under the run's session id and hand it to
      // the ADR 49 hydration path — seeding IS resuming.
      const store = new MemoryTimelineStore();
      // The timeline harness keys the store by its scopeId — `${sessionId}:timeline`.
      // Seeding happens before the harness exists, so build the StoreCtx from the
      // run's known session id directly (the store ignores it — MemoryTimelineStore
      // is in-memory — but the signature is mandatory across the Effect→Promise seam).
      await store.append(`${sessionId}:timeline`, history, { sessionId });
      // ADR 93 — the `timeline` slot is TOP-LEVEL (`createApp({ timeline })`),
      // and the definition IS the options, so the run's store composes over
      // whatever definition the caller supplied.
      finalOptions = {
        ...finalOptions,
        timeline: { ...(finalOptions.timeline as TimelineDefinition | undefined), store },
      };
    }
    const app = await createApp<P, R>(
      root,
      finalOptions as CreateAppOptions<P, R> & {
        readonly compiler: CompilerProtocol | CompilerFactory<R>;
      },
    );
    try {
      const session = await app.createSession({ sessionId });
      const handle = await session.send({
        ...omitUndefined({ messages, props, maxTicks, signal }),
      });
      // Auto-teardown once the execution settles (success, error, or
      // abort). Errors are the caller's to observe via handle.result;
      // teardown itself must never mask them.
      void handle.result
        .catch(() => {})
        .finally(() => {
          void app.close().catch(() => {});
        });
      return handle;
    } catch (cause) {
      await app.close().catch(() => {});
      throw cause;
    }
  })();

  const result = handlePromise.then((h) => h.result);
  // A caller iterating the stream (or only awaiting the handle) never
  // touches `.result` — keep its rejection from surfacing as an
  // unhandled rejection. The promise handed to the caller still
  // rejects when awaited.
  void result.catch(() => {});

  return Object.assign(handlePromise, {
    result,
    events(): AsyncIterable<StreamEvent> {
      return {
        [Symbol.asyncIterator](): AsyncIterator<StreamEvent> {
          // Derived from `handlePromise` and left un-`catch`ed. Minted only
          // when a consumer has asked for the iterator, and the first `next()`
          // awaits it — the `for await` that calls this always attaches. The
          // rejection is ALSO already consumed on the `result` chain above, so
          // it can never surface as unhandled even in the pathological
          // "iterator taken, `next()` never called" case.
          const iterPromise = handlePromise.then((h) => h.events()[Symbol.asyncIterator]());
          return {
            async next(): Promise<IteratorResult<StreamEvent>> {
              return (await iterPromise).next();
            },
          };
        },
      };
    },
  }) as RunHandle;
}
