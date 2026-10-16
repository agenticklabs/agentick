import { genesis } from "./chain.js";
import type { Head } from "./contract.js";
import type { HeadId } from "./store.js";

/** What a stream that does not exist looks like to the fence. */
export const emptyHead = (format: number): Head => ({
  next: 0,
  lastHash: genesis(),
  lowWater: 0,
  anchor: genesis(),
  sealed: false,
  bytes: 0,
  format,
});

/** Whether `head` is the length and prefix `id` names; `null` is the empty stream. */
export const isHead = (head: Head | null, id: HeadId): boolean =>
  head === null
    ? id.next === 0 && sameBytes(id.lastHash, genesis())
    : head.next === id.next && sameBytes(head.lastHash, id.lastHash);

export const copyHead = (head: Head): Head => ({
  ...head,
  lastHash: head.lastHash.slice(),
  anchor: head.anchor.slice(),
});

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
