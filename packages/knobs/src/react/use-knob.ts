/**
 * `useKnob` — `ctx.knob` as a hook, plus a setter and `momentary`.
 *
 * The value comes from `useAgentContext().knob(...)`, which declares the knob
 * in this render and reads the committed value. The subscription re-renders the caller
 * when the value changes from anywhere (`knob_set`, `session.knobs`, another
 * component). `momentary` resets the value to `initial` at execution end.
 *
 * @see ../knob.ts
 */

import { useCallback, useRef, useSyncExternalStore } from "react";
import type { KnobPrimitive } from "@agentick/spec";
import { useAgentContext, useOnExecutionEnd } from "@agentick/compiler-react";

import type { KnobOptions } from "../knob.js";
import { detach } from "@agentick/runtime";

export interface UseKnobOptions extends KnobOptions {
  readonly momentary?: boolean;
}

/** `useState`-compatible: a value, or a function of the previous value. */
export type KnobSetter<T> = (next: T | ((previous: T) => T)) => void;

export function useKnob(
  id: string,
  initial: boolean,
  options?: UseKnobOptions,
): readonly [boolean, KnobSetter<boolean>];
export function useKnob(
  id: string,
  initial: number,
  options?: UseKnobOptions,
): readonly [number, KnobSetter<number>];
export function useKnob(
  id: string,
  initial: string,
  options?: UseKnobOptions,
): readonly [string, KnobSetter<string>];
export function useKnob<T extends KnobPrimitive>(
  id: string,
  initial: T,
  options?: UseKnobOptions,
): readonly [T, KnobSetter<T>];
export function useKnob(
  id: string,
  initial: KnobPrimitive,
  options?: UseKnobOptions,
): readonly [KnobPrimitive, (next: never) => void] {
  const ctx = useAgentContext();
  const { knobs } = ctx.bridges;
  const subscribe = useCallback(
    (listener: () => void) => knobs.subscribe(id, listener),
    [knobs, id],
  );
  const read = useCallback(() => knobs.get(id), [knobs, id]);
  useSyncExternalStore(subscribe, read, read);
  const value = ctx.knob(id, initial, options);

  const initialRef = useRef(initial);
  initialRef.current = initial;
  const lastWrite = useRef<Promise<void>>(Promise.resolve());
  const set = useCallback<KnobSetter<KnobPrimitive>>(
    (next) => {
      const write = () =>
        knobs.set(
          id,
          typeof next === "function" ? next(knobs.get(id) ?? initialRef.current) : next,
        );
      lastWrite.current = lastWrite.current.then(write, write);
      detach(lastWrite.current);
    },
    [knobs, id],
  );

  const momentary = options?.momentary === true;
  useOnExecutionEnd(() => {
    if (momentary) detach(knobs.set(id, initialRef.current));
  });

  return [value, set] as const;
}
