import type { SessionExtension } from "@agentick/spec";
import type { StateHandle } from "./handle.js";

/**
 * A tool handler's `ctx.state`: the session's state store, the one
 * `useSessionState` and `session.state` read, so a write is visible to the
 * next step's render.
 */
export interface HandlerState {
  get<T>(key: string): T | undefined;
  set<T>(key: string, value: T): Promise<void>;
  /** Parallel tool calls updating one key all land. */
  update<T>(key: string, fn: (current: T | undefined) => T): Promise<void>;
  delete(key: string): Promise<void>;
}

/** `resolve` runs on every call, so the handle can be bound before the session's state exists. */
export function createHandlerState(resolveHandle: () => StateHandle | undefined): HandlerState {
  const resolve = (): StateHandle => {
    const handle = resolveHandle();
    if (handle === undefined) throw new Error("ctx.state: the session is no longer resolvable");
    return handle;
  };
  return {
    get: <T>(key: string) => resolve().get(key) as T | undefined,
    set: (key, value) =>
      resolve().set({
        key,
        value,
      }),
    update: <T>(key: string, fn: (current: T | undefined) => T) =>
      resolve().update({
        key,
        fn: (current) => fn(current as T | undefined),
      }),
    delete: (key) =>
      resolve().delete({
        key,
      }),
  };
}

/** Provides `ctx.state` in every session; minted by the `state` slot. */
export function withHandlerState(): SessionExtension {
  return {
    name: "@agentick/state:ctx",
    target: "session",
    install(installer) {
      const state = createHandlerState(
        () => installer.app.getSession?.(installer.sessionId)?.state,
      );
      installer.provideToolCtx("state", () => state);
    },
  };
}
