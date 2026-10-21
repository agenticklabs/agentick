import {
  RESERVED_PREFIX,
  type Entry,
  type Proposed,
  type Seq,
  type StreamName,
} from "../contract.js";

/** Anything that validates: a zod, valibot or arktype schema, or `{ parse }` by hand. */
export interface Schema<T> {
  parse(value: unknown): T;
}

/** Bytes for a value and back. The default is UTF-8 JSON. */
export interface Codec {
  encode(value: unknown): Uint8Array;
  decode(bytes: Uint8Array): unknown;
}

export const json: Codec = {
  encode: (value) => new TextEncoder().encode(JSON.stringify(value)),
  decode: (bytes) => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
};

/**
 * One event name: its current version and schema, and how each older version becomes the
 * next (`upcast[n]` takes version `n` to `n + 1`), so a fold sees the current shape only.
 */
export interface EventDef<T> {
  readonly v: number;
  readonly schema: Schema<T>;
  readonly upcast?: Readonly<Record<number, (older: unknown) => unknown>>;
}

export type EventDefs = Record<string, EventDef<unknown>>;

export type Infer<Def> = Def extends EventDef<infer T> ? T : never;

/** An event a decider proposes: a name of the stream type with that name's data. */
export type Proposal<D extends EventDefs, K extends keyof D & string = keyof D & string> = {
  [N in K]: { readonly type: N; readonly data: Infer<D[N]>; readonly meta?: Uint8Array };
}[K];

/** The ledger's own entries (`$seal`, `$redact`, `$snapshot`) are not events of a stream type: every reader skips them. */
export const isLedgerEntry = (type: string): boolean => type.startsWith(RESERVED_PREFIX);

/** A decoded entry: known (current shape), redacted (known type, data nulled), or unknown (a newer writer, or the ledger's own). */
export type Event<D extends EventDefs> =
  | { [K in keyof D & string]: Known<D, K> | Redacted<K> }[keyof D & string]
  | Unknown;

export interface Decoded {
  readonly seq: Seq;
  readonly meta: Uint8Array | null;
}

export interface Known<D extends EventDefs, K extends keyof D & string> extends Decoded {
  readonly type: K;
  readonly data: Infer<D[K]>;
  readonly redacted: false;
  readonly unknown: false;
}

export interface Redacted<K extends string> extends Decoded {
  readonly type: K;
  readonly data: null;
  readonly redacted: true;
  readonly unknown: false;
}

export interface Unknown extends Decoded {
  /** The entry's `type` as written. */
  readonly type: string;
  readonly data: null;
  readonly redacted: boolean;
  readonly unknown: true;
}

/** A known type whose data fails its schema, or an older version with no upcaster: a writer bug, never skipped. */
export class DecodeError extends Error {
  readonly name = "DecodeError";
  constructor(
    readonly stream: StreamName,
    readonly seq: Seq,
    readonly type: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${stream}#${seq} (${type}): ${message}`, options);
  }
}

export type Constructors<D extends EventDefs> = {
  readonly [K in keyof D & string]: (data: Infer<D[K]>, meta?: Uint8Array) => Proposal<D, K>;
};

export interface StreamTypeBase<D extends EventDefs> {
  /** A name or a `category/*` pattern. */
  readonly pattern: string;
  readonly defs: D;
  readonly codec: Codec;
  matches(stream: StreamName): boolean;
  /** The feed prefix that selects this type's streams, or `undefined` for a single stream. */
  readonly prefix: string | undefined;
  encode(proposal: Proposal<D>): Proposed;
  decode(entry: Entry): Event<D>;
  /** The entry `type` of an event name at its current version. */
  typeOf(name: keyof D & string): string;
  /** The same type under a scope: `Order.in("acme")` matches `acme/order/*`. A tenant is a leading path segment. */
  in(scope: string): StreamType<D>;
}

export type StreamType<D extends EventDefs> = StreamTypeBase<D> & Constructors<D>;

const RESERVED = new Set([
  "pattern",
  "defs",
  "codec",
  "matches",
  "prefix",
  "encode",
  "decode",
  "typeOf",
  "in",
]);

/** A typed, versioned family of streams: `events("order/*", { placed: { v: 1, schema } })`. */
export function events<const D extends EventDefs>(
  pattern: string,
  defs: D,
  options: { readonly codec?: Codec } = {},
): StreamType<D> {
  const codec = options.codec ?? json;
  for (const [name, def] of Object.entries(defs)) {
    if (RESERVED.has(name)) throw new TypeError(`${name} is reserved on a stream type`);
    if (name.startsWith(RESERVED_PREFIX) || name.includes(".")) {
      throw new TypeError(`event name ${name}: no "${RESERVED_PREFIX}" prefix, no "."`);
    }
    if (!Number.isSafeInteger(def.v) || def.v < 1) {
      throw new TypeError(`event ${name}: v is a positive integer`);
    }
    for (const from of Object.keys(def.upcast ?? {})) {
      const n = Number(from);
      if (!Number.isSafeInteger(n) || n < 1 || n >= def.v) {
        throw new TypeError(`event ${name}: upcast keys are versions below v${def.v}`);
      }
    }
  }
  if (pattern.length === 0 || pattern.startsWith(RESERVED_PREFIX) || pattern.startsWith("/")) {
    throw new TypeError(`stream pattern ${JSON.stringify(pattern)}: a name or a category/*`);
  }
  const prefix = pattern.endsWith("/*") ? pattern.slice(0, -1) : undefined;
  const matches = (stream: StreamName) =>
    prefix === undefined ? stream === pattern : stream.startsWith(prefix);
  const typeOf = (name: keyof D & string) => `${name}.v${defs[name]!.v}`;

  const base: StreamTypeBase<D> = {
    pattern,
    defs,
    codec,
    prefix,
    matches,
    typeOf,
    encode: (proposal) => ({
      type: typeOf(proposal.type),
      data: codec.encode(proposal.data),
      ...(proposal.meta === undefined ? {} : { meta: proposal.meta }),
    }),
    decode: (entry) => decode(defs, codec, entry),
    in: (scope) => events(`${assertScope(scope)}/${pattern}`, defs, { codec }),
  };
  const constructors = Object.fromEntries(
    Object.keys(defs).map((name) => [
      name,
      (data: unknown, meta?: Uint8Array) => ({ type: name, data, ...(meta ? { meta } : {}) }),
    ]),
  );
  return Object.freeze({ ...constructors, ...base }) as StreamType<D>;
}

const TYPE = /^(.+)\.v([1-9]\d*)$/;

function decode<D extends EventDefs>(defs: D, codec: Codec, entry: Entry): Event<D> {
  const at: Decoded = { seq: entry.seq, meta: entry.meta };
  const unknown: Unknown = {
    ...at,
    type: entry.type,
    data: null,
    redacted: entry.data === null,
    unknown: true,
  };
  const match = TYPE.exec(entry.type);
  if (!match) return unknown;
  const [, name, version] = match as unknown as [string, string, string];
  const def = Object.hasOwn(defs, name) ? defs[name] : undefined;
  const v = Number(version);
  if (!def || v > def.v) return unknown;
  if (entry.data === null) {
    return { ...at, type: name, data: null, redacted: true, unknown: false } as Event<D>;
  }
  let value: unknown;
  try {
    value = codec.decode(entry.data);
    for (let from = v; from < def.v; from++) {
      const up = def.upcast?.[from];
      if (!up) throw new Error(`no upcaster from v${from}`);
      value = up(value);
    }
    value = def.schema.parse(value);
  } catch (cause) {
    throw new DecodeError(entry.stream, entry.seq, entry.type, String(cause), { cause });
  }
  return { ...at, type: name, data: value, redacted: false, unknown: false } as Event<D>;
}

/** A scope is a path prefix without its slash: non-empty, not the ledger's, no leading or trailing `/`. */
export function assertScope(scope: string): string {
  if (
    scope.length === 0 ||
    scope.startsWith(RESERVED_PREFIX) ||
    scope.endsWith("/") ||
    scope.startsWith("/")
  ) {
    throw new TypeError(
      `scope ${JSON.stringify(scope)}: one or more path segments, no leading "${RESERVED_PREFIX}", no leading or trailing "/"`,
    );
  }
  return scope;
}
