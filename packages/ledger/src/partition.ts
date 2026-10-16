import type { Partition, StreamName } from "./contract.js";

const encoder = new TextEncoder();

/**
 * The partition a stream lives in, for the life of the store: FNV-1a (32-bit) of the
 * name's partition key, finalised with MurmurHash3's fmix32 so names that differ only in a
 * counter still spread evenly, modulo `partitions`. The key is the name up to its first
 * `+`, so `run/abc+inbox` lives beside `run/abc`. Changing this function moves every stream.
 */
export function partitionOf(name: StreamName, partitions: number): Partition {
  const plus = name.indexOf("+");
  const key = encoder.encode(plus === -1 ? name : name.slice(0, plus));
  let hash = 0x811c9dc5;
  for (const byte of key) hash = Math.imul(hash ^ byte, 0x01000193);
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return (hash >>> 0) % partitions;
}
