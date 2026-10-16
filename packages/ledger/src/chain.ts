import { HASH_BYTES, type Hash, type Seq, type StreamName, type WriteId } from "./contract.js";

/**
 * The integrity chain, format 1 (DESIGN.md concern 11: a stream's format is fixed at its
 * creation, recorded on its head and every entry, and every format ever shipped stays here):
 *
 *   frame     = SHA-256( u32 len ‖ stream ‖ u16 len ‖ type ‖ dataHash ‖ 0x00 | 0x01 ‖ metaHash
 *                      ‖ u16 len ‖ writeId ‖ flags )        flags: bit 0 = snapshot
 *   hash(seq) = SHA-256( 0x01 ‖ hash(seq - 1) ‖ u64 seq ‖ frame )
 *
 * Big-endian integers, UTF-8 strings. A frame covers an entry's digests, never its bytes,
 * so an entry whose data has been redacted still verifies; it binds the writeId, so the
 * receipt an append was replayed by is checked too. The predecessor of a stream's first
 * entry is `genesis()`; of an archived stream's first retained entry, its `anchor`.
 * Hashing is synchronous (DESIGN.md §Hashing); the hasher is supplied and `sha256()`
 * resolves the runtime's.
 */
export const FORMAT = 0x01;

/** SHA-256 of `bytes`, synchronously. `assertSha256` checks it against a known vector. */
export type Hasher = (bytes: Uint8Array) => Hash;

/** What one entry's frame covers. */
export interface Frame {
  readonly stream: StreamName;
  readonly type: string;
  readonly dataHash: Hash;
  /** `null` when the entry has no meta. */
  readonly metaHash: Hash | null;
  readonly writeId: WriteId;
  readonly snapshot: boolean;
}

/** The chain functions of one format. */
export interface ChainFormat {
  readonly format: number;
  frameDigest(hash: Hasher, frame: Frame): Hash;
  chain(hash: Hasher, prev: Hash, seq: Seq, frame: Hash): Hash;
  batchDigest(hash: Hasher, frames: readonly Hash[]): Hash;
}

export function frameDigest(hash: Hasher, frame: Frame): Hash {
  return hash(
    concat(
      sized(u32, encoder.encode(frame.stream)),
      sized(u16, encoder.encode(frame.type)),
      frame.dataHash,
      ...(frame.metaHash ? [u8(1), frame.metaHash] : [u8(0)]),
      sized(u16, encoder.encode(frame.writeId)),
      u8(frame.snapshot ? 1 : 0),
    ),
  );
}

// The format byte is this format's own, not a parameter: format 2 will be its own function.
export function chain(hash: Hasher, prev: Hash, seq: Seq, frame: Hash): Hash {
  return hash(concat(u8(FORMAT), prev, u64(seq), frame));
}

/** What an append was: SHA-256 over its frame digests, in order. */
export const batchDigest = (hash: Hasher, frames: readonly Hash[]): Hash => hash(concat(...frames));

/** Every chain format this engine knows, by number. Nothing is ever removed. */
export const FORMATS: ReadonlyMap<number, ChainFormat> = new Map([
  [FORMAT, { format: FORMAT, frameDigest, chain, batchDigest }],
]);

/** 32 zero bytes: the predecessor of every stream's first entry. A fresh copy each call. */
export const genesis = (): Hash => new Uint8Array(HASH_BYTES);

/**
 * The runtime's synchronous SHA-256: `node:crypto` where it resolves (Node, Bun, Deno,
 * Workers with `nodejs_compat`). Elsewhere, throws: pass a `Hasher` (for example
 * `@noble/hashes`) to `createLedger` instead.
 */
export function sha256(): Hasher {
  const crypto = (
    globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }
  ).process?.getBuiltinModule?.("node:crypto") as
    | { createHash(algorithm: string): { update(data: Uint8Array): { digest(): Uint8Array } } }
    | undefined;
  if (!crypto) {
    throw new Error(
      "no synchronous SHA-256 on this runtime: pass `hash` to createLedger (DESIGN.md §Hashing)",
    );
  }
  return (bytes) => new Uint8Array(crypto.createHash("sha256").update(bytes).digest());
}

/** Throws unless `hash` is SHA-256, checked against one known vector. */
export function assertSha256(hash: Hasher): void {
  const probe = Array.from(hash(encoder.encode("abc")), (b) => b.toString(16).padStart(2, "0"));
  if (probe.join("") !== "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") {
    throw new TypeError("hash is not SHA-256");
  }
}

const encoder = new TextEncoder();

const u8 = (n: number): Uint8Array => Uint8Array.of(n);
const u16 = (n: number) => bigEndian(2, (view) => view.setUint16(0, n));
const u32 = (n: number) => bigEndian(4, (view) => view.setUint32(0, n));
const u64 = (n: number) => bigEndian(8, (view) => view.setBigUint64(0, BigInt(n)));

function bigEndian(bytes: number, write: (view: DataView) => void): Uint8Array {
  const out = new Uint8Array(bytes);
  write(new DataView(out.buffer));
  return out;
}

const sized = (length: (n: number) => Uint8Array, bytes: Uint8Array) =>
  concat(length(bytes.length), bytes);

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
