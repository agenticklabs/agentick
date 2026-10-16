import {
  HASH_BYTES,
  LedgerMisuse,
  NAME_BYTES_MAX,
  RESERVED_PREFIX,
  SNAPSHOT,
  TYPE_BYTES_MAX,
  WRITE_ID_BYTES_MAX,
  type AppendRequest,
  type AppendResult,
  type Cursor,
  type Hash,
  type Limits,
  type Partition,
  type Seq,
  type StreamName,
  type WriteId,
} from "./contract.js";

const ENTRY_TYPE = new RegExp(`^[\\x21-\\x7e]{1,${TYPE_BYTES_MAX}}$`);
const encoder = new TextEncoder();

/** The caller's belief about the stream; `null` is `"any"`. */
export type Fence = { readonly next: Seq; readonly lastHash?: Hash } | null;

/** An append request, read once, checked, and copied out of the caller's hands. */
export interface OwnedAppend {
  readonly fence: Fence;
  readonly entries: readonly OwnedEntry[];
  readonly writeId: WriteId;
  readonly seal: boolean;
  readonly archivePrior: boolean;
  /** Payload bytes: data and meta over all entries. */
  readonly bytes: number;
}

export interface OwnedEntry {
  readonly type: string;
  readonly data: Uint8Array<ArrayBuffer>;
  readonly meta: Uint8Array<ArrayBuffer> | null;
}

export function assertStreamName(name: unknown): asserts name is StreamName {
  if (
    typeof name !== "string" ||
    !isText(name, NAME_BYTES_MAX) ||
    name.startsWith(RESERVED_PREFIX)
  ) {
    throw new LedgerMisuse(
      "invalid-stream",
      `a stream name is 1–${NAME_BYTES_MAX} bytes of well-formed UTF-8, without NUL or a leading ${RESERVED_PREFIX}: ${JSON.stringify(name)}`,
    );
  }
}

/**
 * The boundary (DESIGN.md concern 7): one synchronous pass parses the request into owned
 * values through intrinsic accessors, and every check runs on what was parsed, so what is
 * checked is what is written. An entry or batch over its limit is a result, given before
 * anything is copied.
 */
export function ownAppend(
  request: AppendRequest,
  limits: Limits,
): OwnedAppend | Extract<AppendResult, { kind: "too-large" }> {
  if (typeof request !== "object" || request === null) invalid("an append request is an object");
  const { expect, entries, writeId, seal = false, archivePrior = false } = request;

  assertWriteId(writeId);
  if (typeof seal !== "boolean" || typeof archivePrior !== "boolean")
    invalid("seal and archivePrior are booleans");
  const fence = ownFence(expect);
  if (archivePrior && fence === null)
    invalid("archivePrior needs a fence: the snapshot covers the prefix it names");
  if (!Array.isArray(entries)) invalid("entries is an array");

  const parsed: { type: string; data: Uint8Array; meta: Uint8Array | null }[] = [];
  for (let i = 0, n = entries.length; i < n; i++) {
    const entry: unknown = entries[i];
    if (typeof entry !== "object" || entry === null) invalid("an entry is an object");
    const { type, data, meta } = entry as Record<string, unknown>;
    if (typeof type !== "string" || !ENTRY_TYPE.test(type)) {
      invalid(
        `an entry type is 1–${TYPE_BYTES_MAX} printable ASCII bytes: ${JSON.stringify(type)}`,
      );
    }
    if (type.startsWith(RESERVED_PREFIX) && !(type === SNAPSHOT && i === 0 && archivePrior)) {
      invalid(
        `an entry type does not start with ${RESERVED_PREFIX}, except ${SNAPSHOT} first under archivePrior: ${JSON.stringify(type)}`,
      );
    }
    parsed.push({
      type,
      data: byteView(data, "data"),
      meta: meta === undefined ? null : byteView(meta, "meta"),
    });
  }
  if (parsed.length === 0 && !seal) invalid("an append has entries unless it seals");
  if (parsed.length === 0 && archivePrior) invalid("archivePrior keeps a snapshot entry");

  const sizes = parsed.map(({ data, meta }) => data.byteLength + (meta?.byteLength ?? 0));
  if (sizes.some((size) => size > limits.entryBytes)) return tooLarge("entryBytes", limits);
  if (parsed.length + (seal ? 1 : 0) > limits.batchEntries) return tooLarge("batchEntries", limits);
  const bytes = sizes.reduce((total, size) => total + size, 0);
  if (bytes > limits.batchBytes) return tooLarge("batchBytes", limits);

  return {
    fence,
    writeId,
    seal,
    archivePrior,
    bytes,
    entries: parsed.map(({ type, data, meta }) => ({
      type,
      data: data.slice(),
      meta: meta && meta.slice(),
    })),
  };
}

export function assertRead(from: unknown, limit: unknown): asserts from is Seq {
  if (!isCount(from, 0) || !isCount(limit, 1)) {
    throw new LedgerMisuse(
      "invalid-read",
      "from is a non-negative safe integer and limit a positive one",
    );
  }
}

export function assertSeq(seq: unknown): asserts seq is Seq {
  if (!isCount(seq, 0))
    throw new LedgerMisuse("invalid-read", "seq is a non-negative safe integer");
}

export function assertFeed(
  partition: unknown,
  partitions: number,
  cursor: unknown,
  limit: unknown,
  prefix: unknown,
): void {
  assertPartition(partition, partitions);
  assertCursorShape(cursor);
  if (!isCount(limit, 1))
    throw new LedgerMisuse("invalid-read", "limit is a positive safe integer");
  if (prefix !== undefined && typeof prefix !== "string") {
    throw new LedgerMisuse("invalid-read", "prefix is a string");
  }
}

export function assertListing(
  partition: unknown,
  partitions: number,
  after: unknown,
  limit: unknown,
): void {
  assertPartition(partition, partitions);
  if (after !== null) assertStreamName(after);
  if (!isCount(limit, 1))
    throw new LedgerMisuse("invalid-read", "limit is a positive safe integer");
}

export function assertCursors(
  cursors: unknown,
  partitions: number,
): asserts cursors is ReadonlyMap<Partition, Cursor | null> {
  if (!(cursors instanceof Map) || cursors.size === 0) {
    throw new LedgerMisuse("invalid-read", "wait takes a non-empty Map of partition to cursor");
  }
  for (const [partition, cursor] of cursors) {
    assertPartition(partition, partitions);
    assertCursorShape(cursor);
  }
}

function assertCursorShape(cursor: unknown): asserts cursor is Cursor | null {
  if (cursor !== null && typeof cursor !== "string") {
    throw new LedgerMisuse("invalid-cursor", "a cursor is a string from the feed, or null");
  }
}

export function assertPartition(
  partition: unknown,
  partitions: number,
): asserts partition is Partition {
  if (!isCount(partition, 0) || (partition as number) >= partitions) {
    throw new LedgerMisuse("invalid-read", `a partition is 0 .. ${partitions - 1}`);
  }
}

function ownFence(expect: unknown): Fence {
  if (expect === "any") return null;
  if (typeof expect !== "object" || expect === null)
    invalid('expect is { next, lastHash? } or "any"');
  const { next, lastHash } = expect as Record<string, unknown>;
  if (!isCount(next, 0)) invalid("expect.next is a non-negative safe integer");
  if (lastHash === undefined) return { next };
  const hash = byteView(lastHash, "expect.lastHash");
  if (hash.byteLength !== HASH_BYTES) invalid(`expect.lastHash is ${HASH_BYTES} bytes`);
  return { next, lastHash: hash.slice() };
}

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const intrinsic = <T>(key: PropertyKey) =>
  Object.getOwnPropertyDescriptor(typedArrayPrototype, key)!.get! as (this: unknown) => T;
const tagOf = intrinsic<string | undefined>(Symbol.toStringTag);
const bufferOf = intrinsic<ArrayBufferLike>("buffer");
const offsetOf = intrinsic<number>("byteOffset");
const lengthOf = intrinsic<number>("byteLength");
const BYTE_TAGS = new Set(["Uint8Array", "Int8Array", "Uint8ClampedArray"]);

/** A fresh `Uint8Array` view over the caller's bytes, taken through intrinsic accessors. */
function byteView(value: unknown, what: string): Uint8Array {
  const tag = tagOf.call(value);
  if (tag === undefined || !BYTE_TAGS.has(tag)) {
    invalid(`${what} is bytes: a Uint8Array or other one-byte typed array`);
  }
  const buffer = bufferOf.call(value);
  if ((buffer as { detached?: boolean }).detached) invalid(`${what} is a detached buffer`);
  return new Uint8Array(buffer, offsetOf.call(value), lengthOf.call(value));
}

function isText(text: string, maxBytes: number): boolean {
  const bytes = encoder.encode(text).length;
  return text.isWellFormed() && !text.includes("\0") && bytes > 0 && bytes <= maxBytes;
}

const isCount = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min;

export const tooLarge = (limit: keyof Limits, limits: Limits) => ({
  kind: "too-large" as const,
  limit,
  max: limits[limit],
});

function invalid(message: string): never {
  throw new LedgerMisuse("invalid-append", message);
}

export function assertWriteId(writeId: unknown): asserts writeId is string {
  if (
    typeof writeId !== "string" ||
    !isText(writeId, WRITE_ID_BYTES_MAX) ||
    writeId.startsWith(RESERVED_PREFIX)
  ) {
    invalid(
      `a writeId is 1–${WRITE_ID_BYTES_MAX} bytes of well-formed UTF-8, without NUL or a leading ${RESERVED_PREFIX}`,
    );
  }
}
