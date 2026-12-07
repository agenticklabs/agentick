/**
 * `useSessionState` — `ctx.state` as a hook, plus a setter.
 *
 * The value comes from `useAgentContext().state(key, initial)`: the stored
 * value, or `initial` when the key is absent. The subscription re-renders the caller
 * when the key changes from anywhere (a tool handler's `ctx.state`,
 * `session.state`, another component). Not model-visible.
 *
 * @see ../augment.ts
 */

import { useCallback, useRef, useSyncExternalStore } from "react";
import { useAgentContext } from "@agentick/compiler-react";
import { detach } from "@agentick/runtime";

/** `useState`-compatible: a value, or a function of the previous value. */
export type SessionStateSetter<T> = (next: T | ((previous: T) => T)) => void;

export function useSessionState<T>(key: string, initial: T): readonly [T, SessionStateSetter<T>] {
  const ctx = useAgentContext();
  const { state } = ctx.bridges;
  const subscribe = useCallback(
    (listener: () => void) => state.subscribe(key, listener),
    [state, key],
  );
  const read = useCallback(() => state.get(key), [state, key]);
  useSyncExternalStore(subscribe, read, read);
  const value = ctx.state(key, initial);

  const initialRef = useRef(initial);
  initialRef.current = initial;
  const set = useCallback<SessionStateSetter<T>>(
    (next) => {
      if (typeof next !== "function") {
        detach(state.set(key, next));
        return;
      }
      const updater = next as (previous: T) => T;
      detach(
        state.update<T>(key, (current) =>
          updater(state.has(key) ? (current as T) : initialRef.current),
        ),
      );
    },
    [state, key],
  );

  return [value, set] as const;
}
