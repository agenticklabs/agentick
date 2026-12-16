/**
 * Adapter combinators — resilience and routing as pure function
 * composition. Adapters are plain Promise-shaped values, so
 * retry, failover, and observability taps are wrappers, not subsystems:
 *
 * ```ts
 * model: withFallback(openai("gpt-5"), anthropic("claude-sonnet-5"))
 * model: withRetry(openai("gpt-4o"), { attempts: 3 })
 * model: withDeadline(google("gemini-3.7-flash"), { firstChunkMs: 60_000 })
 * model: tapModel(adapter, { onCall, onResult })
 * ```
 *
 * Semantics:
 * - `withRetry` retries the non-streaming call and the stream START
 *   (open + first chunk — generator-shaped adapters surface start
 *   failures only on first pull) on transient errors; once a chunk has
 *   been observed, errors propagate — no partial-stream replay.
 * - `withDeadline` bounds the stream START: no first chunk in time aborts the
 *   attempt with `ProviderTimeout`, which is not transient, so `withRetry`
 *   passes it on and `withFallback` moves to the next adapter.
 * - `withFallback` engages the next adapter when the current one's
 *   call/open fails; NEVER on abort. Delegation starts at each adapter's OWN
 *   `prepareRequest` — the native request is provider-specific, so it is
 *   rebuilt per adapter, never handed over to `send` / `openStream` of a
 *   different provider.
 * - Neither combinator retries/fails-over mid-stream.
 *
 * // TODO(trail-cost-routing): a `routeModel(picker, ...adapters)`
 * // combinator (pick by capability/cost/health) composes from the same
 * // delegation machinery `withFallback` builds here.
 */

import type {
  ExecutionResult,
  DecisionModelAdapter,
  EmbeddingModelAdapter,
  ImageModelAdapter,
  AdapterDelta,
  ExecuteErrorChannel,
  ExecuteInput,
  LanguageModelExecutionResult,
  LanguageModelInput,
  ExecutionTarget,
  ProjectInput,
} from "@agentick/spec";
import { ProviderTimeout } from "@agentick/spec";

import {
  defaultFinalizeStream,
  type LanguageModelAdapter,
  type StreamAccumulatorView,
} from "./language-model-adapter.js";
import type { DeltaTransform } from "./delta-transform.js";

// ============================================================================
// withRetry
// ============================================================================

export interface RetryOptions {
  /** Total attempts including the first. Default 3. */
  readonly attempts?: number;
  /** Base backoff in ms (exponential, full jitter). Default 250. */
  readonly backoffMs?: number;
  /** Retry predicate. Default: {@link isTransientProviderError}. */
  readonly retryOn?: (cause: unknown, attempt: number) => boolean;
}

/**
 * Transient-by-default: HTTP 429 / 5xx (duck-typed `status` /
 * `statusCode` across provider SDKs) and network-level failures
 * (`ECONNRESET`, `ETIMEDOUT`, fetch's `TypeError`-shaped failures).
 */
export function isTransientProviderError(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const c = cause as { status?: unknown; statusCode?: unknown; code?: unknown; name?: unknown };
  const status = typeof c.status === "number" ? c.status : c.statusCode;
  if (typeof status === "number") return status === 429 || status >= 500;
  if (typeof c.code === "string") {
    return ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE", "EAI_AGAIN"].includes(c.code);
  }
  return c.name === "FetchError";
}

function isAborted(
  signal: AbortSignal | undefined,
  adapter: LanguageModelAdapter<never, never>,
  cause: unknown,
): boolean {
  if (signal?.aborted) return true;
  return adapter.isAbortError?.(cause) ?? false;
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Open a stream AND pull its first chunk. "The stream has started" is
 * defined as "produced its first chunk" — generator-shaped adapters
 * defer all errors to iteration, so an open-only probe would never see
 * a failure to start. The pulled chunk is re-yielded first.
 */
async function openThroughFirstChunk<TRaw, TChunk>(
  adapter: LanguageModelAdapter<TRaw, TChunk>,
  request: unknown,
  signal: AbortSignal | undefined,
): Promise<AsyncIterable<TChunk>> {
  if (!adapter.openStream) {
    throw new Error(`adapter '${adapter.provider}' does not support streaming (no openStream)`);
  }
  const iter = await adapter.openStream(request, signal);
  const it = iter[Symbol.asyncIterator]();
  const first = await it.next(); // failures to START surface here
  return (async function* reassemble(): AsyncIterable<TChunk> {
    if (!first.done) yield first.value;
    while (true) {
      const n = await it.next();
      if (n.done) return;
      yield n.value;
    }
  })();
}

/**
 * Retry transient provider failures with jittered exponential backoff.
 * Streaming retries the START only (through the first chunk) — a
 * stream that has produced output is never replayed. Abort is never
 * retried.
 */
function withLanguageModelRetry<TRaw, TChunk>(
  adapter: LanguageModelAdapter<TRaw, TChunk>,
  options: RetryOptions = {},
): LanguageModelAdapter<TRaw, TChunk> {
  const attempts = options.attempts ?? 3;
  const backoffMs = options.backoffMs ?? 250;
  const retryOn = options.retryOn ?? isTransientProviderError;

  async function attempt<T>(fn: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    let lastCause: unknown;
    for (let i = 1; i <= attempts; i++) {
      try {
        return await fn();
      } catch (cause) {
        lastCause = cause;
        const abortish = isAborted(signal, adapter as LanguageModelAdapter<never, never>, cause);
        if (abortish || i === attempts || !retryOn(cause, i)) throw cause;
        await delay(backoffMs * 2 ** (i - 1) * Math.random());
      }
    }
    throw lastCause;
  }

  return {
    ...adapter,
    send: (request, signal) => attempt(() => adapter.send(request, signal), signal),
    ...(adapter.openStream !== undefined
      ? {
          openStream: (request: TRequestOf<typeof adapter>, signal: AbortSignal | undefined) =>
            attempt(() => openThroughFirstChunk(adapter, request, signal), signal),
        }
      : {}),
  };
}

/** The `TRequest` an adapter's `send`/`openStream` consume. */
type TRequestOf<A> =
  A extends LanguageModelAdapter<infer _R, infer _C, infer TReq> ? TReq : unknown;

// ============================================================================
// withDeadline
// ============================================================================

export interface DeadlineOptions {
  /** Longest one attempt may take to produce its first chunk. */
  readonly firstChunkMs: number;
}

/**
 * Abort a stream that has not started in time. A provider that accepts the
 * request and then holds it produces no error to retry or fail over on, only
 * a wait. Non-streaming `send` is not bounded: it has no first chunk.
 */
export function withDeadline<TRaw, TChunk>(
  adapter: LanguageModelAdapter<TRaw, TChunk>,
  { firstChunkMs }: DeadlineOptions,
): LanguageModelAdapter<TRaw, TChunk> {
  if (adapter.openStream === undefined) return adapter;
  return {
    ...adapter,
    openStream: async (request: TRequestOf<typeof adapter>, signal: AbortSignal | undefined) => {
      const attempt = new AbortController();
      const linked = signal ? AbortSignal.any([signal, attempt.signal]) : attempt.signal;
      const started = openThroughFirstChunk(adapter, request, linked);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeout = new ProviderTimeout({ timeoutMs: firstChunkMs });
          attempt.abort(timeout);
          started.catch(() => undefined);
          reject(timeout);
        }, firstChunkMs);
      });
      try {
        return await Promise.race([started, expired]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// ============================================================================
// withFallback
// ============================================================================

/** How long an adapter whose stream died mid-flight is tried last. */
const MID_STREAM_BENCH_MS = 60_000;

/** How long a ranked chain tries an adapter last after its attempt failed (a timeout included). */
const FAILED_BENCH_MS = 60_000;

/** Weight of the newest sample in an adapter's smoothed start time. */
const START_MS_WEIGHT = 0.3;

/** Internal currencies — the serving adapter rides with its raw/chunk. */
interface FallbackRaw {
  readonly adapter: LanguageModelAdapter;
  readonly raw: unknown;
}
interface FallbackChunk {
  readonly adapter: LanguageModelAdapter;
  readonly chunk: unknown;
}

/**
 * Provider failover: try each adapter in order; the next engages when
 * the current one's call / stream-open fails. Never on abort. A stream
 * that dies after its first chunk is not replayed here — its deltas are
 * already out — but the adapter is benched, so the caller's retry (the
 * session's `tickFailurePolicy`) is served by the next one.
 * Each adapter builds its own params from the canonical
 * input; per-execution serving state is isolated via the accumulator
 * (WeakMap-keyed), so one composite serves concurrent executions.
 *
 * The composite self-describes as the FIRST adapter (`target`,
 * transforms, projection). Compose adapters that share canonical
 * projection; a custom-`project` primary (e.g. anthropic) projects for
 * the whole chain.
 * // TODO(trail-per-serving-transforms): adapterTransforms are compiled
 * // by the consumer before the serving adapter is known — today the
 * // primary's transforms apply chain-wide.
 */
function withLanguageModelFallback(
  chain: readonly [LanguageModelAdapter, ...LanguageModelAdapter[]],
  ranked = false,
): LanguageModelAdapter<FallbackRaw, FallbackChunk> {
  const first = chain[0];
  const serving = new WeakMap<StreamAccumulatorView, LanguageModelAdapter>();

  /** The request names the primary's model; a fallback asks for its own. The primary keeps a target the session set. */
  const requestFor = (
    a: LanguageModelAdapter,
    request: unknown,
  ): ExecuteInput<LanguageModelInput> => {
    const input = request as ExecuteInput<LanguageModelInput>;
    return a === first ? input : { ...input, target: a.target };
  };

  const benchedUntil = new Map<LanguageModelAdapter, number>();
  const isBenched = (a: LanguageModelAdapter): boolean => (benchedUntil.get(a) ?? 0) > Date.now();

  /** Recent time to first chunk (to answer, for `send`), smoothed; ranked chains only. */
  const startMs = new Map<LanguageModelAdapter, number>();
  const observe = (a: LanguageModelAdapter, ms: number): void => {
    const prior = startMs.get(a);
    startMs.set(a, prior === undefined ? ms : prior + START_MS_WEIGHT * (ms - prior));
  };
  const unmeasuredLast = (a: LanguageModelAdapter): number =>
    startMs.get(a) ?? Number.MAX_SAFE_INTEGER;

  /**
   * Healthy adapters first, benched ones kept as the last resort. A ranked chain
   * orders the healthy ones by how fast they have been starting; one not yet
   * measured keeps its declared place behind the measured ones.
   */
  const candidates = (): readonly LanguageModelAdapter[] => {
    const healthy = chain.filter((a) => !isBenched(a));
    const ordered = ranked
      ? [...healthy].sort((x, y) => unmeasuredLast(x) - unmeasuredLast(y))
      : healthy;
    return [...ordered, ...chain.filter(isBenched)];
  };

  async function tryChain<T>(
    signal: AbortSignal | undefined,
    run: (a: LanguageModelAdapter) => Promise<T>,
  ): Promise<T> {
    let lastCause: unknown;
    for (const a of candidates()) {
      const started = Date.now();
      try {
        const value = await run(a);
        if (ranked) observe(a, Date.now() - started);
        return value;
      } catch (cause) {
        if (isAborted(signal, a as LanguageModelAdapter<never, never>, cause)) throw cause;
        if (ranked) {
          observe(a, Date.now() - started);
          benchedUntil.set(a, Date.now() + FAILED_BENCH_MS);
        }
        lastCause = cause;
      }
    }
    throw lastCause;
  }

  return {
    provider: first.provider,
    target: first.target,
    ...(first.streamByDefault !== undefined ? { streamByDefault: first.streamByDefault } : {}),
    ...(first.customBlocks !== undefined ? { customBlocks: first.customBlocks } : {}),

    // Native requests are provider-specific — defer building to the
    // serving adapter inside send/openStream. The composite's
    // prepareRequest is an identity-stash of the canonical ExecuteInput;
    // each inner adapter runs its OWN prepareRequest on it.
    prepareRequest: (input: ExecuteInput<LanguageModelInput>): unknown => input,

    send: (request, signal) =>
      tryChain<FallbackRaw>(signal, async (a) => {
        const raw = await a.send(a.prepareRequest(requestFor(a, request)), signal);
        return { adapter: a, raw };
      }),

    openStream: (request, signal) =>
      tryChain<AsyncIterable<FallbackChunk>>(signal, async (a) => {
        const iter = await openThroughFirstChunk(
          a,
          a.prepareRequest(requestFor(a, request)),
          signal,
        );
        return (async function* tag(): AsyncIterable<FallbackChunk> {
          try {
            for await (const chunk of iter) yield { adapter: a, chunk };
          } catch (cause) {
            if (!isAborted(signal, a as LanguageModelAdapter<never, never>, cause)) {
              benchedUntil.set(a, Date.now() + MID_STREAM_BENCH_MS);
            }
            throw cause;
          }
        })();
      }),

    mapChunk: (chunk, accum) => {
      serving.set(accum, chunk.adapter);
      return chunk.adapter.mapChunk(chunk.chunk, accum);
    },

    reconstructRaw: (accum, modelSeen) => {
      const a = serving.get(accum) ?? first;
      return { adapter: a, raw: a.reconstructRaw(accum, modelSeen) };
    },

    finalizeStream: (accum) => {
      const a = serving.get(accum) ?? first;
      return a.finalizeStream ? a.finalizeStream(accum) : defaultFinalizeStream(accum);
    },

    postProcessForNormalize: (raw: FallbackRaw): FallbackRaw =>
      raw.adapter.postProcessForNormalize
        ? { adapter: raw.adapter, raw: raw.adapter.postProcessForNormalize(raw.raw) }
        : raw,

    normalize: (raw: FallbackRaw): LanguageModelExecutionResult => raw.adapter.normalize(raw.raw),

    servedTarget: (raw: FallbackRaw): ExecutionTarget =>
      raw.adapter.servedTarget?.(raw.raw) ?? raw.adapter.target,

    // Forward the serving adapter's metadata, and stamp the degradation when a
    // non-first adapter served: the executor merges this into the result's
    // `finishMetadata`, which is where an adopter audits (or renders) that a
    // fallback engaged. Absent when the first adapter served — presence IS the
    // signal.
    extractMetadata: (raw: FallbackRaw): Readonly<Record<string, unknown>> | undefined => {
      const inner = raw.adapter.extractMetadata?.(raw.raw);
      if (raw.adapter === first) return inner;
      return {
        ...(inner ?? {}),
        fallback: {
          provider: raw.adapter.provider,
          ...(raw.adapter.target.modelId !== undefined
            ? { modelId: raw.adapter.target.modelId }
            : {}),
          ...(first.target.modelId !== undefined ? { primary: first.target.modelId } : {}),
        },
      };
    },

    ...(first.project ? { project: (input: ProjectInput) => first.project!(input) } : {}),
    ...(first.adapterTransforms
      ? { adapterTransforms: (): readonly DeltaTransform[] => first.adapterTransforms!() }
      : {}),
    isAbortError: (cause) => chain.some((a) => a.isAbortError?.(cause) ?? false),
    ...(first.mapProviderError
      ? {
          mapProviderError: (cause: unknown): ExecuteErrorChannel => first.mapProviderError!(cause),
        }
      : {}),
  };
}

// ============================================================================
// tapModel
// ============================================================================

export interface ModelTap {
  /** Before the provider request (both call and stream open). */
  readonly onCall?: (params: unknown, target: ExecutionTarget) => void;
  /** After normalize — the canonical result. */
  readonly onResult?: (result: LanguageModelExecutionResult) => void;
  /** Each canonical delta produced by mapChunk. */
  readonly onDelta?: (delta: AdapterDelta) => void;
}

/** Observability tap — never alters behavior; tap errors are swallowed. */
export function tapModel<TRaw, TChunk>(
  adapter: LanguageModelAdapter<TRaw, TChunk>,
  tap: ModelTap,
): LanguageModelAdapter<TRaw, TChunk> {
  const safe = (fn?: () => void): void => {
    try {
      fn?.();
    } catch {
      /* taps never break the pipeline */
    }
  };
  return {
    ...adapter,
    send: (request, signal) => {
      safe(() => tap.onCall?.(request, adapter.target));
      return adapter.send(request, signal);
    },
    ...(adapter.openStream !== undefined
      ? {
          openStream: (request: TRequestOf<typeof adapter>, signal: AbortSignal | undefined) => {
            safe(() => tap.onCall?.(request, adapter.target));
            return adapter.openStream!(request, signal);
          },
        }
      : {}),
    mapChunk: (chunk, accum) => {
      const deltas = adapter.mapChunk(chunk, accum);
      if (tap.onDelta) for (const d of deltas) safe(() => tap.onDelta!(d));
      return deltas;
    },
    normalize: (raw) => {
      const result = adapter.normalize(raw);
      safe(() => tap.onResult?.(result));
      return result;
    },
  };
}

// ============================================================================
// Modality families (ADR 105) — the same combinators over a single call
// ============================================================================
//
// An image, embedding or decision adapter has ONE async call, so retry and fallback are
// the language-model semantics minus the stream: transient → retry with the
// same jittered backoff; a chain serves the first adapter that succeeds and
// stamps `finishMetadata.fallback` (same shape as the LM's) when it wasn't
// the primary. Abort is never retried and never falls through.

const isImageModelAdapter = (a: unknown): a is ImageModelAdapter =>
  typeof (a as ImageModelAdapter).generate === "function";
const isEmbeddingModelAdapter = (a: unknown): a is EmbeddingModelAdapter =>
  typeof (a as EmbeddingModelAdapter).embed === "function";
const isDecisionModelAdapter = (a: unknown): a is DecisionModelAdapter =>
  typeof (a as DecisionModelAdapter).decide === "function";

function retryCall<A extends unknown[], R>(
  call: (...args: A) => Promise<R>,
  signalIndex: number,
  options: RetryOptions,
): (...args: A) => Promise<R> {
  const attempts = options.attempts ?? 3;
  const backoffMs = options.backoffMs ?? 250;
  const retryOn = options.retryOn ?? isTransientProviderError;
  return async (...args: A): Promise<R> => {
    const signal = args[signalIndex] as AbortSignal | undefined;
    for (let i = 1; ; i++) {
      try {
        return await call(...args);
      } catch (cause) {
        if (signal?.aborted || i === attempts || !retryOn(cause, i)) throw cause;
        await delay(backoffMs * 2 ** (i - 1) * Math.random());
      }
    }
  };
}

function fallbackMetadata(
  served: { provider: string; target: ExecutionTarget },
  first: { target: ExecutionTarget },
): Readonly<Record<string, unknown>> {
  return {
    fallback: {
      provider: served.provider,
      ...(served.target.modelId !== undefined ? { modelId: served.target.modelId } : {}),
      ...(first.target.modelId !== undefined ? { primary: first.target.modelId } : {}),
    },
  };
}

async function fallbackChain<
  A extends { provider: string; target: ExecutionTarget },
  R extends ExecutionResult,
>(chain: readonly A[], signal: AbortSignal | undefined, run: (a: A) => Promise<R>): Promise<R> {
  let lastCause: unknown;
  for (const a of chain) {
    try {
      const result = await run(a);
      return a === chain[0]
        ? result
        : {
            ...result,
            finishMetadata: { ...(result.finishMetadata ?? {}), ...fallbackMetadata(a, chain[0]!) },
          };
    } catch (cause) {
      if (signal?.aborted) throw cause;
      lastCause = cause;
    }
  }
  throw lastCause;
}

/**
 * Retry transient provider failures with exponential, full-jitter backoff.
 * Works on every adapter family: language models (streaming retries the
 * START only), image models, embedding models, decision models.
 */
export function withRetry(adapter: ImageModelAdapter, options?: RetryOptions): ImageModelAdapter;
export function withRetry(
  adapter: EmbeddingModelAdapter,
  options?: RetryOptions,
): EmbeddingModelAdapter;
export function withRetry(
  adapter: DecisionModelAdapter,
  options?: RetryOptions,
): DecisionModelAdapter;
export function withRetry<TRaw, TChunk>(
  adapter: LanguageModelAdapter<TRaw, TChunk>,
  options?: RetryOptions,
): LanguageModelAdapter<TRaw, TChunk>;
export function withRetry(adapter: unknown, options: RetryOptions = {}): unknown {
  if (isImageModelAdapter(adapter)) {
    return { ...adapter, generate: retryCall(adapter.generate.bind(adapter), 1, options) };
  }
  if (isEmbeddingModelAdapter(adapter)) {
    return { ...adapter, embed: retryCall(adapter.embed.bind(adapter), 1, options) };
  }
  if (isDecisionModelAdapter(adapter)) {
    return {
      ...adapter,
      decide: retryCall(adapter.decide.bind(adapter), 1, options) as DecisionModelAdapter["decide"],
    };
  }
  return withLanguageModelRetry(adapter as LanguageModelAdapter, options);
}

/**
 * Serve from the first adapter in the chain that succeeds. A degraded call
 * carries `finishMetadata.fallback` — the audit signal — on every family.
 */
export function withFallback(
  first: ImageModelAdapter,
  ...rest: readonly ImageModelAdapter[]
): ImageModelAdapter;
export function withFallback(
  first: EmbeddingModelAdapter,
  ...rest: readonly EmbeddingModelAdapter[]
): EmbeddingModelAdapter;
export function withFallback(
  first: DecisionModelAdapter,
  ...rest: readonly DecisionModelAdapter[]
): DecisionModelAdapter;
export function withFallback(
  first: LanguageModelAdapter,
  ...rest: readonly LanguageModelAdapter[]
): LanguageModelAdapter<FallbackRaw, FallbackChunk>;
export function withFallback(first: unknown, ...rest: readonly unknown[]): unknown {
  if (isImageModelAdapter(first)) {
    const chain = [first, ...(rest as ImageModelAdapter[])];
    return {
      provider: first.provider,
      target: first.target,
      generate: (input, signal) => fallbackChain(chain, signal, (a) => a.generate(input, signal)),
    } satisfies ImageModelAdapter;
  }
  if (isEmbeddingModelAdapter(first)) {
    const chain = [first, ...(rest as EmbeddingModelAdapter[])];
    return {
      provider: first.provider,
      target: first.target,
      embed: (input, signal) => fallbackChain(chain, signal, (a) => a.embed(input, signal)),
    } satisfies EmbeddingModelAdapter;
  }
  if (isDecisionModelAdapter(first)) {
    const chain = [first, ...(rest as DecisionModelAdapter[])];
    return {
      provider: first.provider,
      target: first.target,
      decide: ((input, signal) =>
        fallbackChain(chain, signal, (a) =>
          a.decide(input, signal),
        )) as DecisionModelAdapter["decide"],
    } satisfies DecisionModelAdapter;
  }
  return withLanguageModelFallback([
    first as LanguageModelAdapter,
    ...(rest as LanguageModelAdapter[]),
  ]);
}

/**
 * {@link withFallback} ordered by health: each call goes first to the adapter
 * that has been starting fastest, and an adapter whose attempt failed (a
 * deadline included) is tried last for a minute. One attempt at a time, as
 * {@link withFallback}. For equivalent models: the order changes per call.
 */
export function withRankedFallback(
  first: LanguageModelAdapter,
  ...rest: readonly LanguageModelAdapter[]
): LanguageModelAdapter<FallbackRaw, FallbackChunk> {
  return withLanguageModelFallback([first, ...rest], true);
}
