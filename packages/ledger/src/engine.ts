import {
  isLedgerError,
  LedgerAmbiguous,
  LedgerCorrupt,
  LedgerIncompatible,
  LedgerMisuse,
  LedgerUnavailable,
  RESERVED_PREFIX,
  REDACT,
  SEAL,
  type AppendOptions,
  type AppendResult,
  type Entry,
  type ErrorContext,
  type Hash,
  type LedgerError,
  type Ledger,
  type Limits,
  type Partition,
  type Seq,
  type StreamName,
  type WriteId,
} from "./contract.js";
import { admission, type Admission, type Refusal } from "./admission.js";
import { assertSha256, FORMATS, sha256, type ChainFormat, type Hasher } from "./chain.js";
import { copyHead, emptyHead, sameBytes } from "./head.js";
import { DEFAULT_LIMITS } from "./limits.js";
import { memory } from "./memory.js";
import { partitionOf } from "./partition.js";
import {
  FIRST,
  START,
  step,
  type Decision,
  type Effect,
  type Input,
  type Machine,
  type PlannedCommit,
  type Rules,
  type Said,
} from "./machine.js";
import type { LedgerStore, Loaded, NewEntry, Receipt } from "./store.js";
import {
  assertCursors,
  assertFeed,
  assertListing,
  assertRead,
  assertSeq,
  assertPartition,
  assertStreamName,
  assertWriteId,
  ownAppend,
  tooLarge,
  type Fence,
  type OwnedAppend,
  type OwnedEntry,
} from "./validate.js";
import { verifier, type Verifier } from "./verify.js";

/**
 * The environment the engine runs in (DESIGN.md concern 5). The engine owns no clock, no
 * randomness, no timer, no hash and no logger of its own, so a run is a function of its
 * inputs; a simulation supplies all of these and replays a seed exactly.
 */
export interface LedgerEnv<Trace = unknown> {
  /** Monotonic milliseconds: the engine measures intervals and never needs wall time. */
  readonly now: () => number;
  /** Uniform in `[0, 1)`. */
  readonly random: () => number;
  readonly hash: Hasher;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Every transition, synchronously; an exception here is swallowed and counted (concern 12). */
  readonly observe: (event: LedgerEvent<Trace>) => void;
  readonly budget: Budget;
}

/** Bounds (DESIGN.md concern 8): what the engine refuses rather than queues, and its tuning. */
export interface Budget {
  /** Payload bytes of appends admitted and not yet settled; past it, `append` is refused before anything is sent. */
  readonly inFlightBytes: number;
  /** Appends queued behind each other on one stream; likewise. */
  readonly laneDepth: number;
  /** How long one `append` has, from admission, before it settles. The store's retention must exceed it. */
  readonly deadlineMs: number;
  /** Full jitter over a doubling bound before another round: `baseMs` after the first, capped at `capMs`. */
  readonly backoff: { readonly baseMs: number; readonly capMs: number };
  /** How often `wait` polls a store that has no `wait` of its own. */
  readonly pollMs: number;
}

export const DEFAULT_BUDGET: Budget = {
  inFlightBytes: 64 * 1024 * 1024,
  laneDepth: 1024,
  deadlineMs: 2_000,
  backoff: { baseMs: 2, capMs: 250 },
  pollMs: 250,
};

/** What every event of one call carries: the call, and how far into it the event is. */
interface Correlation {
  /** One per `append`, `redact` or `wait` call of this ledger. */
  readonly callId: number;
  /** Milliseconds since the call was admitted. */
  readonly elapsedMs: number;
}

/** What every event of an append or redaction carries. */
interface CallIdentity {
  readonly stream: StreamName;
  readonly partition: Partition;
  readonly writeId: WriteId;
}

interface Attempt {
  /** 1 for the first attempt. */
  readonly attempt: number;
}

/**
 * One transition of the machine, or an admission or wait event, as `env.observe` sees it:
 * the kinds are the actions of `specs/EngineOverStore.tla` plus what happens around them, and
 * each carries what the machine knows at that transition, typed per kind. The ledger emits;
 * what to count, trace or alert on is the sink's.
 */
export type LedgerEvent<Trace = unknown> = Correlation & {
  /** What the caller passed as `AppendOptions.trace`. */
  readonly trace?: Trace;
} & (
    | ({ readonly kind: "admitted" } & CallIdentity)
    | ({ readonly kind: "refused"; readonly reason: Refusal } & CallIdentity)
    | ({ readonly kind: "aborted" } & CallIdentity)
    | (Said & CallIdentity)
    /** The interpreter waits before another round; `attempt` is the round just completed. */
    | ({ readonly kind: "backoff"; readonly ms: number } & CallIdentity & Attempt)
    /** A fatal error left the machine: `code` is the error's. */
    | ({
        readonly kind: "fatal";
        readonly code: string;
        readonly attempts: number;
        readonly epoch?: number;
      } & CallIdentity)
    | { readonly kind: "waitArmed" }
    | { readonly kind: "waitWoke"; readonly partitions: readonly Partition[] }
    | { readonly kind: "observeFailed"; readonly failures: number }
  );

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type CallEvent = Extract<LedgerEvent, CallIdentity>;
type CallPayload = Without<CallEvent, keyof Correlation | "trace" | keyof CallIdentity>;

const DEFAULT_PAGE = 100;

/** A `Ledger` over a store it owns: every rule of the contract, applied once, here. */
export function createLedger<Trace = unknown>(
  store: LedgerStore = memory(),
  env: Partial<LedgerEnv<Trace>> = {},
): Ledger<Trace> {
  const budget: Budget = {
    ...DEFAULT_BUDGET,
    ...env.budget,
    backoff: { ...DEFAULT_BUDGET.backoff, ...env.budget?.backoff },
  };
  const hash = env.hash ?? sha256();
  const ctx: Context = {
    store,
    hash,
    budget,
    now: env.now ?? monotonicNow,
    random: env.random ?? Math.random,
    sleep: env.sleep ?? sleep,
    emit: observer(env.observe ?? noop),
    verify: verifier(store, hash),
    closing: new AbortController(),
    admission: admission(budget),
    calls: 0,
  };
  assertStore(store, ctx);

  const { partitions, limits } = store;
  const inFlight = new Set<Promise<unknown>>();
  let disposed: Promise<void> | undefined;

  /** Every call: refused once closing, tracked while it runs. */
  const call = <T>(operation: () => Promise<T>): Promise<T> => {
    if (ctx.closing.signal.aborted) return Promise.reject(closed());
    const running = operation();
    const forget = () => void inFlight.delete(running);
    inFlight.add(running);
    running.then(forget, forget);
    return running;
  };

  /**
   * Admission (concern 8) and the lane slot (concern 7), both taken synchronously: an append
   * is refused before anything is sent, or queued behind its stream's earlier appends in call
   * order, with its deadline already running.
   */
  const admit = (
    stream: StreamName,
    owned: Owned,
    options: AppendOptions<Trace> | undefined,
  ): Promise<AppendResult> => {
    const partition = partitionOf(stream, partitions);
    const started = ctx.now();
    const callId = ++ctx.calls;
    const identity: CallIdentity = { stream, partition, writeId: owned.writeId };
    const at = (payload: CallPayload) =>
      ctx.emit({
        callId,
        elapsedMs: ctx.now() - started,
        trace: options?.trace,
        ...identity,
        ...payload,
      } as LedgerEvent);
    const refusal = ctx.admission.refuses(stream, owned.bytes);
    if (refusal) {
      at({ kind: "refused", reason: refusal });
      throw new LedgerUnavailable(
        `${stream}: over budget (${refusal}), nothing was sent`,
        identity,
      );
    }
    at({ kind: "admitted" });
    const framed = frame(ctx.hash, stream, owned, partition, store.guarantees.formats.writes);
    return ctx.admission.enter(stream, owned.bytes, () => {
      if (options?.signal?.aborted) {
        at({ kind: "aborted" });
        throw (
          options.signal.reason ?? new LedgerUnavailable(`${stream}: withdrawn before it was sent`)
        );
      }
      return run(ctx, framed, { started, at });
    });
  };

  return {
    partitions,
    guarantees: store.guarantees,
    limits,

    append: (stream, request, options) =>
      call(async () => {
        assertStreamName(stream);
        const owned = ownAppend(request, limits);
        if ("kind" in owned) return owned;
        return admit(stream, owned, options);
      }),

    info: ((stream: StreamName, writeId?: WriteId) =>
      call(async () => {
        assertStreamName(stream);
        if (writeId !== undefined) assertWriteId(writeId);
        const loaded = ctx.verify.loaded(
          stream,
          await reading(() => store.load(stream, writeId), { stream }),
          writeId,
        );
        if (!loaded.head) return null;
        const info = { ...copyHead(loaded.head), epoch: loaded.epoch };
        if (writeId === undefined) return info;
        const { receipt } = loaded;
        return {
          ...info,
          landed: receipt && {
            first: receipt.first,
            last: receipt.last,
            lastHash: receipt.lastHash.slice(),
          },
        };
      })) as Ledger<Trace>["info"],

    read: (stream, from, limit = DEFAULT_PAGE) =>
      call(async () => {
        assertStreamName(stream);
        assertRead(from, limit);
        const slice = ctx.verify.slice(
          stream,
          from,
          await reading(() => store.readStream(stream, from, limit), { stream }),
        );
        const { head, entries } = slice;
        if (head && from < head.lowWater) {
          return { kind: "archived", lowWater: head.lowWater, anchor: head.anchor.slice() };
        }
        const end = head?.next ?? 0;
        const next = Math.min(from + entries.length, end);
        return { kind: "entries", entries, next, atHead: next === end };
      }),

    readAll: (partition, cursor, { limit = DEFAULT_PAGE, prefix } = {}) =>
      call(async () => {
        assertFeed(partition, partitions, cursor, limit, prefix);
        return ctx.verify.page(
          partition,
          await reading(() => store.readPartition(partition, cursor, { limit, prefix }), {
            partition,
          }),
        );
      }),

    end: (partition) =>
      call(async () => {
        assertPartition(partition, partitions);
        return reading(() => store.end(partition), { partition });
      }),

    readStreams: (partition, after, limit = DEFAULT_PAGE) =>
      call(async () => {
        assertListing(partition, partitions, after, limit);
        return reading(() => store.readStreams(partition, after, limit), { partition });
      }),

    // `behind` then `wait` is safe: the store's `wait` arms before it checks (concern 6).
    wait: (cursors, signal) =>
      call(async () => {
        assertCursors(cursors, partitions);
        const callId = ++ctx.calls;
        const started = ctx.now();
        const until = signal ? AbortSignal.any([signal, ctx.closing.signal]) : ctx.closing.signal;
        for (;;) {
          signal?.throwIfAborted();
          if (ctx.closing.signal.aborted) throw closed();
          const ready = await reading(() => store.behind(cursors));
          if (ready.length > 0) {
            ctx.emit({
              kind: "waitWoke",
              callId,
              elapsedMs: ctx.now() - started,
              partitions: ready,
            });
            return ready;
          }
          ctx.emit({ kind: "waitArmed", callId, elapsedMs: ctx.now() - started });
          await reading(() =>
            store.wait ? store.wait(cursors, until) : ctx.sleep(budget.pollMs, until),
          );
        }
      }),

    redact: (stream, seq) =>
      call(async () => {
        assertStreamName(stream);
        assertSeq(seq);
        const slice = ctx.verify.slice(
          stream,
          seq,
          await reading(() => store.readStream(stream, seq, 1), { stream }),
        );
        const { head, epoch } = slice;
        const [entry] = slice.entries;
        if (!head || seq >= head.next) {
          throw new LedgerMisuse("invalid-read", `${stream}#${seq}: no such entry`, { stream });
        }
        if (!entry) return { kind: "reclaimed", lowWater: head.lowWater, epoch };
        if (entry.type.startsWith(RESERVED_PREFIX)) {
          throw new LedgerMisuse("invalid-read", `${stream}#${seq}: the ledger's own entry`, {
            stream,
          });
        }
        if (entry.data === null) return { kind: "already", epoch };
        const result = await admit(stream, redaction(seq, entry), undefined);
        if (result.kind !== "ok") {
          throw new LedgerCorrupt(`${stream}: a redaction was refused as ${result.kind}`, {
            stream,
          });
        }
        return { kind: "redacted", audit: result.first, epoch: result.epoch };
      }),

    health: () =>
      call(async () => ({
        ...(await reading(() => store.health())),
        ...ctx.admission.levels(),
      })),

    [Symbol.asyncDispose]() {
      disposed ??= (async () => {
        ctx.closing.abort();
        await Promise.allSettled(inFlight);
        await store[Symbol.asyncDispose]();
      })();
      return disposed;
    },
  };
}

/** What the machine runs with. `Trace` stays outside: `emit` takes the event with the trace already on it. */
interface Context {
  readonly store: LedgerStore;
  readonly hash: Hasher;
  readonly budget: Budget;
  readonly now: () => number;
  readonly random: () => number;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly emit: (event: LedgerEvent) => void;
  readonly verify: Verifier;
  readonly closing: AbortController;
  readonly admission: Admission;
  calls: number;
}

/** A redaction nulls one position and accounts for the bytes it frees. */
interface Redaction {
  readonly seq: Seq;
  /** The nulled data's length, subtracted from `bytes` when the position is retained. */
  readonly bytes: number;
}

/** A validated append; a redaction is a system append that also nulls one position. */
interface Owned extends OwnedAppend {
  readonly redact?: Redaction;
}

/** The system append `redact` admits: the audit record, and the position it nulls. */
function redaction(seq: Seq, entry: Entry): Owned {
  const data = new TextEncoder().encode(JSON.stringify({ seq, dataHash: hex(entry.dataHash) }));
  return {
    fence: null,
    writeId: `${REDACT}/${seq}`,
    seal: false,
    archivePrior: false,
    bytes: data.byteLength,
    entries: [{ type: REDACT, data, meta: null }],
    redact: { seq, bytes: entry.data!.byteLength },
  };
}

interface Call {
  readonly started: number;
  readonly at: (payload: CallPayload) => void;
}

/** A store's declarations are inputs too: checked once, here (concern 7). */
function assertStore(store: LedgerStore, ctx: Context): void {
  const { backend, guarantees } = store;
  const refuse = (what: string): never => {
    throw new RangeError(`${backend}: ${what}`);
  };
  if (!Number.isSafeInteger(store.partitions) || store.partitions < 1) {
    refuse("partitions is a positive safe integer");
  }
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
    if (!Number.isFinite(store.limits[key]) || store.limits[key] < 0) {
      refuse(`limits.${key} is a finite non-negative number`);
    }
  }
  for (const key of ["entryBytes", "batchEntries", "batchBytes"] as const) {
    if (store.limits[key] < DEFAULT_LIMITS[key]) {
      refuse(`limits.${key} is below the portable floor ${DEFAULT_LIMITS[key]}`);
    }
  }
  if (
    store.limits.streamBytesSoft > store.limits.streamBytes ||
    store.limits.streamEntriesSoft > store.limits.streamEntries
  ) {
    refuse("a soft limit does not exceed its hard limit");
  }
  if (!(typeof guarantees.retention === "number" && guarantees.retention > 0)) {
    refuse("guarantees.retention is positive");
  }
  if (guarantees.retention <= ctx.budget.deadlineMs) {
    refuse(
      `retention (${guarantees.retention} ms) does not exceed the append deadline (${ctx.budget.deadlineMs} ms): a retry could land twice`,
    );
  }
  if (typeof guarantees.storeId !== "string" || guarantees.storeId.length === 0) {
    refuse("guarantees.storeId names the store");
  }
  const unknown = [guarantees.formats.writes, ...guarantees.formats.reads].filter(
    (f) => !FORMATS.has(f),
  );
  if (unknown.length > 0) {
    throw new LedgerIncompatible(
      `${backend}: this engine does not know chain format ${unknown.join(", ")}`,
    );
  }
  assertSha256(ctx.hash);
}

/** An append, validated, copied and framed before the store is touched. */
interface Framed {
  readonly stream: StreamName;
  readonly writeId: WriteId;
  readonly partition: Partition;
  readonly fence: Fence;
  readonly entries: readonly OwnedEntry[];
  readonly bytes: number;
  readonly seal: boolean;
  readonly archivePrior: boolean;
  readonly redact: Redaction | undefined;
  /** Frames and the batch digest, computed once per format the stream may be in. */
  framesIn(format: number): FramedBatch;
}

interface FramedBatch {
  readonly format: ChainFormat;
  readonly batch: readonly FramedEntry[];
  readonly digest: Hash;
}

interface FramedEntry {
  readonly entry: OwnedEntry;
  readonly dataHash: Hash;
  readonly frame: Hash;
  readonly snapshot: boolean;
}

/** Frames depend only on the request and the format, so they are computed once and reused across retries. */
function frame(
  hash: Hasher,
  stream: StreamName,
  owned: Owned,
  partition: Partition,
  writes: number,
): Framed {
  const entries: readonly OwnedEntry[] = owned.seal
    ? [...owned.entries, { type: SEAL, data: new Uint8Array(), meta: null }]
    : owned.entries;
  const cache = new Map<number, FramedBatch>();
  const framesIn = (number: number): FramedBatch => {
    const known = cache.get(number);
    if (known) return known;
    const format = FORMATS.get(number)!;
    const batch = entries.map((entry, i): FramedEntry => {
      const snapshot = owned.archivePrior && i === 0;
      const dataHash = hash(entry.data);
      const frame = format.frameDigest(hash, {
        stream,
        type: entry.type,
        dataHash,
        metaHash: entry.meta && hash(entry.meta),
        writeId: owned.writeId,
        snapshot,
      });
      return { entry, dataHash, frame, snapshot };
    });
    const framed = {
      format,
      batch,
      digest: format.batchDigest(
        hash,
        batch.map((f) => f.frame),
      ),
    };
    cache.set(number, framed);
    return framed;
  };
  framesIn(writes);
  return {
    stream,
    writeId: owned.writeId,
    partition,
    fence: owned.fence,
    entries,
    bytes: owned.bytes,
    seal: owned.seal,
    archivePrior: owned.archivePrior,
    redact: owned.redact,
    framesIn,
  };
}

/**
 * The interpreter of `machine.ts`: performs each effect against the store and the clock,
 * turns what came back into the next input, and says every transition on `env.observe`.
 * Fatal store errors — the store contradicted itself, was misused, or is incompatible — never
 * reach the machine; they leave here, tagged with the call.
 */
async function run(ctx: Context, append: Framed, call: Call): Promise<AppendResult> {
  const { store } = ctx;
  const rules: Rules = {
    decide: (loaded, byEarlierCall) => decide(ctx, append, loaded, byEarlierCall),
    replay: (loaded, receipt) => replay(ctx, append, receipt, loaded, false),
    unfenced: append.fence === null,
  };
  const load = async (): Promise<Input> => {
    try {
      const read = await store.load(append.stream, append.writeId);
      return { kind: "loaded", loaded: ctx.verify.loaded(append.stream, read, append.writeId) };
    } catch (cause) {
      if (fatal(cause)) throw cause;
      return { kind: "loadFailed", cause };
    }
  };
  const commit = async ({ ifHead, write }: PlannedCommit): Promise<Input> => {
    try {
      return { kind: "replied", applied: await store.commit(append.stream, ifHead, write) };
    } catch (cause) {
      if (fatal(cause)) throw cause;
      const unsent = isLedgerError(cause) && cause.code === "unavailable";
      return { kind: unsent ? "refused" : "unknown", cause };
    }
  };
  const closing = (): boolean => ctx.closing.signal.aborted;
  const spent = (): boolean => ctx.now() - call.started >= ctx.budget.deadlineMs || closing();
  // A round that began before the deadline completes; a backoff cut short by closing does not.
  const perform = async (effect: Effect): Promise<Input> => {
    switch (effect.kind) {
      case "load":
        return load();
      case "again":
        if (spent()) return { kind: "deadline" };
        if (effect.backoff) await backoff(ctx, effect.round - 1, call);
        if (closing()) return { kind: "deadline" };
        return load();
      case "commit":
        return commit(effect.planned);
      default:
        throw new TypeError(`${effect.kind} is not performed`);
    }
  };

  let state: Machine = START;
  let effect = FIRST;
  for (;;) {
    switch (effect.kind) {
      case "return":
        return effect.result;
      case "fail":
        throw failure(ctx, append, effect, call);
      case "raise":
        throw tagged(effect.error, append, effect.round, call);
      default:
    }
    let input: Input;
    try {
      input = await perform(effect);
    } catch (error) {
      throw tagged(error, append, effect.round, call);
    }
    const next = step(rules, state, input);
    for (const said of next.said) call.at(said);
    state = next.state;
    effect = next.effect;
  }
}

/** The error a round that gave up throws, with the call's context and how long it took. */
function failure(
  ctx: Context,
  append: Framed,
  effect: Extract<Effect, { kind: "fail" }>,
  call: Call,
): LedgerError {
  const { attempts } = effect;
  const context: ErrorContext = {
    stream: append.stream,
    partition: append.partition,
    writeId: append.writeId,
    attempts,
    epoch: effect.epoch,
    cause: effect.cause,
  };
  const detail = `after ${attempts} attempts in ${ctx.now() - call.started} ms`;
  return effect.outcome === "unavailable"
    ? new LedgerUnavailable(`${append.stream}: not appended ${detail}`, context)
    : new LedgerAmbiguous(
        `${append.stream}: a commit's outcome is still unknown ${detail}`,
        context,
      );
}

/** A store error no retry can fix: the store contradicted itself, was misused, or is incompatible. */
const fatal = (error: unknown): boolean =>
  isLedgerError(error) && error.code !== "unavailable" && error.code !== "ambiguous";

/** A fatal error leaves with the call's context and an event. */
function tagged(error: unknown, append: Framed, attempts: number, call: Call): unknown {
  if (isLedgerError(error)) {
    Object.assign(error, {
      stream: error.stream ?? append.stream,
      partition: error.partition ?? append.partition,
      writeId: error.writeId ?? append.writeId,
      attempts: error.attempts ?? attempts,
    });
    call.at({ kind: "fatal", code: error.code, attempts, epoch: error.epoch });
  }
  return error;
}

/**
 * The contract's decision order over one consistent read of the stream: replay, sealed,
 * archived, conflict, too-large, then the write. Pure.
 */
function decide(ctx: Context, append: Framed, loaded: Loaded, byEarlierCall: boolean): Decision {
  const { limits } = ctx.store;
  const head = loaded.head ?? emptyHead(ctx.store.guarantees.formats.writes);
  const framed = append.framesIn(head.format);
  if (loaded.receipt) return replay(ctx, append, loaded.receipt, loaded, byEarlierCall);

  const { fence } = append;
  const refusal = { next: head.next, lastHash: head.lastHash.slice(), epoch: loaded.epoch };
  if (head.sealed && append.redact === undefined) return { kind: "sealed", ...refusal };
  if (fence && fence.next < head.lowWater) {
    return { kind: "archived", lowWater: head.lowWater, anchor: head.anchor.slice() };
  }
  if (
    fence &&
    (fence.next !== head.next || (fence.lastHash && !sameBytes(fence.lastHash, head.lastHash)))
  ) {
    return { kind: "conflict", ...refusal };
  }
  const first = head.next;
  const next = first + framed.batch.length;
  const lowWater = append.archivePrior ? first : head.lowWater;
  const bytes = retainedBytes(head, append);
  if (!alwaysFits(append)) {
    if (bytes > limits.streamBytes) return tooLarge("streamBytes", limits);
    if (next - lowWater > limits.streamEntries) return tooLarge("streamEntries", limits);
  }

  const entries: NewEntry[] = [];
  let lastHash = head.lastHash;
  for (const [i, { entry, dataHash, frame, snapshot }] of framed.batch.entries()) {
    const seq = first + i;
    lastHash = framed.format.chain(ctx.hash, lastHash, seq, frame);
    entries.push({
      stream: append.stream,
      seq,
      type: entry.type,
      data: entry.data,
      meta: entry.meta,
      dataHash,
      hash: lastHash,
      format: head.format,
      writeId: append.writeId,
      snapshot,
    });
  }
  const receipt: Receipt = {
    writeId: append.writeId,
    first,
    last: next - 1,
    prevHash: head.lastHash,
    lastHash,
    digest: framed.digest,
    format: head.format,
  };
  return {
    commit: {
      ifHead: { epoch: loaded.epoch, next: head.next, lastHash: head.lastHash },
      write: {
        partition: append.partition,
        head: {
          next,
          lastHash,
          lowWater,
          anchor: append.archivePrior ? head.lastHash : head.anchor,
          sealed: head.sealed || append.seal,
          bytes,
          format: head.format,
        },
        entries,
        receipt,
        ...(append.redact === undefined ? {} : { redact: append.redact.seq }),
      },
      result: {
        kind: "ok",
        first,
        last: next - 1,
        next,
        lastHash: lastHash.slice(),
        epoch: loaded.epoch,
        replayed: false,
        bytes,
        nearLimit: bytes >= limits.streamBytesSoft || next - lowWater >= limits.streamEntriesSoft,
      },
    },
  };
}

/** The stream's retained bytes after the append: a snapshot restarts the count, a redaction frees what it nulls. */
function retainedBytes(head: { bytes: number; lowWater: Seq }, append: Framed): number {
  if (append.archivePrior) return append.bytes;
  const freed = append.redact && append.redact.seq >= head.lowWater ? append.redact.bytes : 0;
  return head.bytes + append.bytes - freed;
}

/** A terminal append — at most one entry and the seal — or a redaction always fits. */
const alwaysFits = (append: Framed): boolean => terminal(append) || append.redact !== undefined;

const terminal = (append: Framed): boolean => append.seal && append.entries.length <= 2;

/** The writeId already landed. It is this append only if it landed as this batch, where fenced. */
function replay(
  ctx: Context,
  append: Framed,
  receipt: Receipt,
  loaded: Loaded,
  byEarlierCall: boolean,
): Exclude<Decision, { commit: unknown }> {
  const { limits } = ctx.store;
  const head = loaded.head!;
  const framed = append.framesIn(receipt.format);
  const { fence } = append;
  const same =
    sameBytes(receipt.digest, framed.digest) &&
    (!fence ||
      (fence.next === receipt.first &&
        (!fence.lastHash || sameBytes(fence.lastHash, receipt.prevHash))));
  if (!same) {
    return {
      misuse: new LedgerMisuse(
        "write-id-reused",
        `${append.stream}: writeId ${append.writeId} already wrote a different append`,
        { stream: append.stream, writeId: append.writeId, epoch: loaded.epoch },
      ),
    };
  }
  return {
    kind: "ok",
    first: receipt.first,
    last: receipt.last,
    next: receipt.last + 1,
    lastHash: receipt.lastHash.slice(),
    epoch: loaded.epoch,
    replayed: byEarlierCall,
    bytes: head.bytes,
    nearLimit:
      head.bytes >= limits.streamBytesSoft || head.next - head.lowWater >= limits.streamEntriesSoft,
  };
}

/** An unknown failure on a read: nothing was written, so nothing is ambiguous. */
async function reading<T>(operation: () => Promise<T>, where: ErrorContext = {}): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (isLedgerError(error)) throw error;
    throw new LedgerUnavailable(error instanceof Error ? error.message : String(error), {
      ...where,
      cause: error,
    });
  }
}

/** Full jitter over a capped exponential: retries spread out instead of synchronising. */
async function backoff(ctx: Context, completed: number, call: Call): Promise<void> {
  const { baseMs, capMs } = ctx.budget.backoff;
  const ms = ctx.random() * Math.min(capMs, baseMs * 2 ** (completed - 1));
  call.at({ kind: "backoff", attempt: completed, ms });
  await ctx.sleep(ms, ctx.closing.signal);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
    if (signal.aborted) done();
  });
}

/** `env.observe` as the engine calls it: never throwing into the machine. */
function observer<Trace>(observe: LedgerEnv<Trace>["observe"]): Context["emit"] {
  const sink = observe as (event: LedgerEvent) => void;
  let failures = 0;
  return (event) => {
    try {
      sink(event);
    } catch {
      failures++;
      try {
        sink({ kind: "observeFailed", callId: event.callId, elapsedMs: event.elapsedMs, failures });
      } catch {
        // The sink is broken; the machine is not.
      }
    }
  };
}

const monotonicNow = (): number => performance.now();

const closed = () => new LedgerUnavailable("the ledger is closed");

const noop = () => {};

const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
