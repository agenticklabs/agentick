/**
 * `Delegation` — the curated ctx handle behind the delegation tools.
 *
 * A tool handler reaches a sub-agent through this, never through `ctx.session`
 * (a curated projection, never the raw harness). The
 * app wires it per session with a resolver for the live session; the resolver
 * runs at DISPATCH, when the session is guaranteed registered.
 *
 * Two verbs, one axis: `spawn` starts a worker with a FRESH context, `fork` a
 * worker that INHERITS this conversation through an entry (internal ∧
 * inherited). Both are `session.spawn` underneath — a worker is a worker
 * whether or not it took the transcript — and both hand back a handle: the
 * tool returns the answer, a program keeps the handle to steer or stop it.
 */

import type {
  SendResult,
  SessionExecutionHandle,
  SessionExtension,
  SessionHarnessProtocol,
} from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";

export interface DelegationInput {
  /** The task handed to the sub-agent. A spawned one cannot see this conversation; state everything it needs. */
  readonly task: string;
  /**
   * A named root registered on the app (`createApp({ agents })`); absent, the
   * child is a fresh instance of this session's own agent.
   */
  readonly agent?: string;
  /** A short label for the sub-session — surfaced on the child's registry entry (graph/UI). */
  readonly title?: string;
  /** Ceiling on the child's ticks for this task. */
  readonly maxTicks?: number;
  /** Stamped onto the child session — the adopter's bag (a principal, a tenant). */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DelegationForkInput extends DelegationInput {
  /** Inherit this conversation through this entry; absent, through the tip. */
  readonly entryId?: string;
}

export interface DelegationResult {
  /** The sub-agent's final answer — concatenated assistant text. */
  readonly response: string;
  readonly sessionId: string;
}

export interface DelegationHandle {
  readonly sessionId: string;
  readonly executionId: string;
  readonly result: Promise<DelegationResult>;
  /** A follow-up into the same child, once the current run has settled. */
  send(task: string): Promise<DelegationResult>;
  abort(reason?: string): Promise<void>;
}

export interface Delegation {
  /** A worker with a fresh context. */
  spawn(input: DelegationInput, meta?: DelegationMeta): Promise<DelegationHandle>;
  /** A worker that inherits this conversation — internal ∧ inherited. */
  fork(input: DelegationForkInput, meta?: DelegationMeta): Promise<DelegationHandle>;
}

export interface DelegationMeta {
  /** The tool call that delegated — the child's origin stamp. */
  readonly originCallId?: string;
}

export interface DelegationOptions {
  /** Named roots a task may ask for by name. */
  readonly agents?: Readonly<Record<string, unknown>>;
  /**
   * The parent's adopter metadata bag, read at dispatch — a child carries it
   * forward unless the call overrides keys. The framework's `principal` descends
   * on its own; this is for what the adopter stamped beside it (a tenant, a
   * principal object its stores read).
   */
  readonly metadata?: () => MaybePromise<Readonly<Record<string, unknown>> | undefined>;
}

type MaybePromise<T> = T | Promise<T>;

export class UnknownDelegationAgentError extends Error {
  constructor(
    readonly agent: string,
    readonly known: readonly string[],
  ) {
    super(
      `delegation: no agent named "${agent}"${known.length > 0 ? ` (known: ${known.join(", ")})` : " (the app registers none)"}`,
    );
    this.name = "UnknownDelegationAgentError";
  }
}

export function createDelegation<P>(
  resolveSession: () => SessionHarnessProtocol<P> | undefined,
  options: DelegationOptions = {},
): Delegation {
  const agents = options.agents ?? {};

  const parent = (): SessionHarnessProtocol<P> => {
    const session = resolveSession();
    if (session === undefined) {
      throw new Error("delegation: the parent session is no longer resolvable");
    }
    return session;
  };

  const rootFor = (name: string | undefined): unknown => {
    if (name === undefined) return undefined;
    if (!(name in agents)) throw new UnknownDelegationAgentError(name, Object.keys(agents));
    return agents[name];
  };

  const worker = async (
    input: DelegationInput,
    branch: string | true | undefined,
    meta: DelegationMeta | undefined,
  ): Promise<DelegationHandle> => {
    const child = (await parent().spawn(
      omitUndefined({
        agent: rootFor(input.agent),
        branch,
        metadata: mergedMetadata(await options.metadata?.(), input),
        originCallId: meta?.originCallId,
      }),
    )) as SessionHarnessProtocol<P>;
    const run = (task: string): Promise<SessionExecutionHandle> =>
      child.send(
        omitUndefined({
          messages: [{ role: "user", content: task }],
          maxTicks: input.maxTicks,
        }),
      );
    const first = await run(input.task);
    const settle = (handle: SessionExecutionHandle): Promise<DelegationResult> =>
      handle.result.then((r: SendResult) => ({ response: r.response, sessionId: child.id }));
    return {
      sessionId: child.id,
      executionId: first.executionId,
      result: settle(first),
      send: async (task) => settle(await run(task)),
      abort: (reason) => child.abort(reason),
    };
  };

  return {
    spawn: (input, meta) => worker(input, undefined, meta),
    fork: (input, meta) => worker(input, input.entryId ?? true, meta),
  };
}

/** Provides `ctx.delegation` in every session. */
export function withDelegation(agents?: Readonly<Record<string, unknown>>): SessionExtension {
  return {
    name: "@agentick/session:delegation",
    target: "session",
    install(installer) {
      const delegation = createDelegation(
        () => installer.app.getSession?.(installer.sessionId),
        omitUndefined({
          agents,
          metadata: () => installer.metadata,
        }),
      );
      installer.provideToolCtx("delegation", () => delegation);
    },
  };
}

function mergedMetadata(
  inherited: Readonly<Record<string, unknown>> | undefined,
  input: DelegationInput,
): Readonly<Record<string, unknown>> | undefined {
  const bag = {
    ...(inherited ?? {}),
    ...(input.metadata ?? {}),
    ...(input.title !== undefined ? { title: input.title } : {}),
  };
  return Object.keys(bag).length > 0 ? bag : undefined;
}
