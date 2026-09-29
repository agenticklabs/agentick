import type { Unsubscribe } from "@agentick/spec";
import { DestroyRef, inject, signal, type Signal } from "@angular/core";

/** A signal bound to a handle, and the call that unbinds it. */
export interface Bound<T> {
  readonly value: Signal<T>;
  readonly release: () => void;
}

/** The caller owns the lifetime: bind `release` to whatever owns the binding. */
export function fromHandle<T>(
  read: () => T,
  subscribe: (listener: () => void) => Unsubscribe,
): Bound<T> {
  const value = signal(read());
  return {
    value: value.asReadonly(),
    release: subscribe(() => value.set(read())),
  };
}

/** A `ChannelView` or any handle with `get()` + `subscribe`. */
export interface ValueSource<T> {
  get(): T;
  subscribe(listener: () => void): Unsubscribe;
}

/** Injection context only; released with the injector. */
export function injectValue<T>(source: ValueSource<T>): Signal<T> {
  const bound = fromHandle(
    () => source.get(),
    (listener) => source.subscribe(listener),
  );
  inject(DestroyRef).onDestroy(bound.release);
  return bound.value;
}
