import { useSyncExternalStore } from "react";

import type { Snapshottable } from "@agentick/client";

/** A `ChannelView` (`session.status`, any `channelView`) or a `Snapshottable` store (`Chat`). */
export type ValueSource<T> = {
  subscribe(listener: () => void): () => void;
} & ({ get(): T } | Snapshottable<T>);

export function useValue<T>(source: ValueSource<T>): T {
  const read = "snapshot" in source ? () => source.snapshot() : () => source.get();
  return useSyncExternalStore(source.subscribe, read, read);
}
