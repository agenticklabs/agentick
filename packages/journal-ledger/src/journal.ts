/**
 * An `OperationJournal` over `@agentick/ledger`.
 *
 * One stream per operation, `op/<opId>`: its phases are the entries, each
 * appended under the writeId `<opId>:<phase>`, so a redelivered phase replays
 * instead of duplicating, and the terminal seals the stream. `lookupTerminal`
 * is one head read of that stream, from any process over the same store.
 * Events with no operation land in `journal/events`.
 *
 * It keeps memoized operations only: the runner sends it nothing else, so what
 * reaches it is what a re-run can replay, and those payloads are JSON. A
 * payload that is not JSON fails the append, loudly.
 */

import { Effect, Stream } from "effect";
import type { Cursor as FeedCursor, Entry, Ledger, Partition, StreamName } from "@agentick/ledger";
import { LedgerCursorStale, LedgerMisuse } from "@agentick/ledger";
import { compileQuery } from "@agentick/runtime";
import type {
  CompiledMatcher,
  Cursor,
  EventKey,
  EventQuery,
  JournalError,
  JournalReadFrom,
  LogMetrics,
  Maybe,
  OperationJournal,
  OrphanedOperation,
  OrphanQuery,
  ProtocolEvent,
  TerminalEvent,
} from "@agentick/spec";
import { CursorEvictedError, ReadFailed, WriteFailed } from "@agentick/spec";

const OP_STREAMS = "op/";
const EVENT_STREAM: StreamName = "journal/events";
const ENTRY_TYPES = "op.";
const PAGE = 256;

export interface LedgerJournalOptions {
  /** Dispose the ledger when the journal closes. Default: the ledger is the caller's. */
  readonly ownsLedger?: boolean;
}

export function createLedgerJournal(ledger: Ledger, options?: LedgerJournalOptions): LedgerJournal {
  return new LedgerJournal(ledger, options);
}

interface Scan {
  readonly from: "beginning" | "latest";
  readonly skip?: number;
  readonly matcher: CompiledMatcher<ProtocolEvent>;
  readonly follow: boolean;
  readonly signal?: AbortSignal;
}

export class LedgerJournal implements OperationJournal {
  readonly keeps = "memoized" as const;
  private readonly readers = new Set<AbortController>();
  private closed = false;

  constructor(
    private readonly ledger: Ledger,
    private readonly options: LedgerJournalOptions = {},
  ) {}

  append(event: ProtocolEvent): Effect.Effect<void, JournalError, never> {
    return Effect.tryPromise({ try: () => this.appendOne(event), catch: asWriteFailed });
  }

  appendBatch(events: ReadonlyArray<ProtocolEvent>): Effect.Effect<void, JournalError, never> {
    return Effect.tryPromise({
      try: async () => {
        for (const event of events) await this.appendOne(event);
      },
      catch: asWriteFailed,
    });
  }

  read(
    cursor: Cursor,
    matcher: CompiledMatcher<ProtocolEvent>,
  ): Stream.Stream<ProtocolEvent, CursorEvictedError, never> {
    return this.events(
      (signal) =>
        this.scan({ from: "beginning", skip: cursor.value, matcher, follow: true, signal }),
      (cause) => (cause instanceof CursorEvictedError ? Stream.fail(cause) : Stream.die(cause)),
    );
  }

  hasSubscriberFor(_key: EventKey): boolean {
    return !this.closed && this.readers.size > 0;
  }

  metrics(): LogMetrics {
    return {
      eventsPerSecond: 0,
      subscriberCount: this.readers.size,
      cursorLagP99: 0,
      dropRate: 0,
      retentionEvents: 0,
    };
  }

  lookupTerminal(opId: string): Effect.Effect<Maybe<TerminalEvent>, JournalError, never> {
    return Effect.tryPromise({ try: () => this.terminalOf(opId), catch: asReadFailed });
  }

  readByQuery(
    query: EventQuery,
    from: JournalReadFrom,
  ): Stream.Stream<ProtocolEvent, JournalError, never> {
    const matcher = compileQuery(query);
    const scan: Scan =
      from === "latest"
        ? { from: "latest", matcher, follow: false }
        : {
            from: "beginning",
            skip: from === "beginning" ? 0 : from.offset,
            matcher,
            follow: false,
          };
    return this.events(
      (signal) => this.scan({ ...scan, signal }),
      (cause) => Stream.fail(asReadFailed(cause)),
    );
  }

  tail(query: EventQuery): Stream.Stream<ProtocolEvent, JournalError, never> {
    const matcher = compileQuery(query);
    return this.events(
      (signal) => this.scan({ from: "latest", matcher, follow: true, signal }),
      (cause) => Stream.fail(asReadFailed(cause)),
    );
  }

  findOrphaned(
    query: OrphanQuery = {},
  ): Effect.Effect<readonly OrphanedOperation[], JournalError, never> {
    return Effect.tryPromise({ try: () => this.orphans(query), catch: asReadFailed });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const reader of this.readers) reader.abort();
    this.readers.clear();
    if (this.options.ownsLedger === true) await this.ledger[Symbol.asyncDispose]();
  }

  // ────────── the ledger side ──────────

  private async appendOne(event: ProtocolEvent): Promise<void> {
    if (this.closed) throw new WriteFailed({ cause: new Error("journal closed") });
    const opId = event.opId;
    const stream = opId === undefined ? EVENT_STREAM : `${OP_STREAMS}${opId}`;
    const writeId = opId === undefined ? event.id : `${opId}:${event.phase}`;
    let result;
    try {
      result = await this.ledger.append(stream, {
        expect: "any",
        writeId,
        entries: [{ type: `${ENTRY_TYPES}${event.phase}`, data: encode(event) }],
        seal: opId !== undefined && event.phase === "terminal",
      });
    } catch (cause) {
      // The same (opId, phase) with other content: the first one stands.
      if (cause instanceof LedgerMisuse && cause.code === "write-id-reused") return;
      throw cause;
    }
    // `sealed` is a phase arriving after the terminal; there is nothing left to record.
    if (result.kind === "ok" || result.kind === "sealed") return;
    throw new WriteFailed({
      cause: new Error(`the ledger refused ${event.name} ${event.phase}: ${result.kind}`),
    });
  }

  private async terminalOf(opId: string): Promise<Maybe<TerminalEvent>> {
    const stream = `${OP_STREAMS}${opId}`;
    const info = await this.ledger.info(stream);
    if (info === null || !info.sealed || info.next < 2) return { some: false };
    // The terminal is the entry the seal closed over.
    const from = Math.max(info.lowWater, info.next - 2);
    const page = await this.ledger.read(stream, from, info.next - from);
    if (page.kind !== "entries") return { some: false };
    for (const entry of page.entries) {
      if (entry.type !== `${ENTRY_TYPES}terminal`) continue;
      const event = decode(entry);
      const terminal = event === undefined ? undefined : terminalEventOf(event);
      if (terminal !== undefined) return { some: true, value: terminal };
    }
    return { some: false };
  }

  private async orphans(query: OrphanQuery): Promise<readonly OrphanedOperation[]> {
    const inFlight = new Map<string, ProtocolEvent>();
    for await (const event of this.scan({
      from: "beginning",
      matcher: () => true,
      follow: false,
    })) {
      if (event.opId === undefined) continue;
      if (event.phase === "terminal") inFlight.delete(event.opId);
      else inFlight.set(event.opId, event);
    }
    const cutoff =
      query.olderThan === undefined ? Number.POSITIVE_INFINITY : Date.now() - query.olderThan;
    const out: OrphanedOperation[] = [];
    for (const event of inFlight.values()) {
      if (query.surface !== undefined && event.surface !== query.surface) continue;
      if (event.timestamp > cutoff) continue;
      out.push({
        opId: event.opId!,
        surface: event.surface,
        name: event.name,
        latestTimestamp: event.timestamp,
      });
    }
    return out;
  }

  /**
   * Every partition's feed, a page per partition per round, each round ordered
   * by `storedAt`. Within a stream the order is the feed's; across streams in
   * different partitions it is the store's clock, which is what a journal read
   * can promise over a partitioned log.
   */
  private async *scan(scan: Scan): AsyncGenerator<ProtocolEvent, void, undefined> {
    const partitions = Array.from({ length: this.ledger.partitions }, (_, p) => p);
    const cursors = new Map<Partition, FeedCursor | null>();
    for (const p of partitions) {
      cursors.set(p, scan.from === "latest" ? await this.ledger.end(p) : null);
    }
    let skip = scan.skip ?? 0;
    let ordinal = 0;
    const aborted = (): boolean => scan.signal?.aborted === true;
    while (!this.closed && !aborted()) {
      const round: { readonly event: ProtocolEvent; readonly at: number; readonly p: Partition }[] =
        [];
      let caughtUp = true;
      for (const p of partitions) {
        let page;
        try {
          page = await this.ledger.readAll(p, cursors.get(p) ?? null, { limit: PAGE });
        } catch (cause) {
          if (cause instanceof LedgerCursorStale) {
            cursors.set(p, cause.resumeFrom);
            caughtUp = false;
            continue;
          }
          throw cause;
        }
        if (page.kind === "trimmed") {
          throw new CursorEvictedError({
            requested: { value: ordinal },
            oldestAvailable: { value: ordinal },
          });
        }
        cursors.set(p, page.next);
        if (!page.caughtUp) caughtUp = false;
        for (const entry of page.entries) {
          const event = decode(entry);
          if (event !== undefined) round.push({ event, at: entry.storedAt, p });
        }
      }
      round.sort((a, b) => a.at - b.at || a.p - b.p);
      for (const { event } of round) {
        ordinal += 1;
        if (skip > 0) {
          skip -= 1;
          continue;
        }
        if (scan.matcher(event)) yield event;
      }
      if (!caughtUp) continue;
      if (!scan.follow) return;
      try {
        await this.ledger.wait(cursors, scan.signal);
      } catch (cause) {
        if (this.closed || aborted()) return;
        throw cause;
      }
    }
  }

  private events<E>(
    run: (signal: AbortSignal) => AsyncIterable<ProtocolEvent>,
    onError: (cause: unknown) => Stream.Stream<never, E, never>,
  ): Stream.Stream<ProtocolEvent, E, never> {
    return Stream.unwrapScoped(
      Effect.gen(this, function* () {
        if (this.closed) return Stream.empty as Stream.Stream<ProtocolEvent, E, never>;
        const controller = new AbortController();
        this.readers.add(controller);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            controller.abort();
            this.readers.delete(controller);
          }),
        );
        return Stream.fromAsyncIterable(run(controller.signal), (cause) => cause).pipe(
          Stream.catchAll(onError),
        );
      }),
    );
  }
}

// ────────── encoding ──────────

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * A phase before the terminal is a marker: its payload is the operation's
 * input, which the bus carries and a memo never reads back. The terminal's
 * result is what replays and must survive intact; its error need only stay
 * readable, since what threw is rarely data.
 */
function encode(event: ProtocolEvent): Uint8Array {
  const stored: ProtocolEvent =
    event.phase === "terminal"
      ? {
          ...event,
          ...(event.error !== undefined
            ? { error: readable(event.error) as ProtocolEvent["error"] }
            : {}),
          payload: payloadWithReadableError(event.payload),
        }
      : { ...event, payload: undefined };
  return encoder.encode(JSON.stringify(stored));
}

function payloadWithReadableError(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null || !("error" in payload)) return payload;
  return { ...(payload as Record<string, unknown>), error: readable(payload.error) };
}

function readable(value: unknown): unknown {
  if (value === undefined) return undefined;
  const seen = new WeakSet<object>();
  const text = JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner === "bigint") return inner.toString();
    if (typeof inner === "function") return undefined;
    if (typeof inner === "object" && inner !== null) {
      if (seen.has(inner)) return "[Circular]";
      seen.add(inner);
    }
    return inner;
  });
  return text === undefined ? undefined : (JSON.parse(text) as unknown);
}

function decode(entry: Entry): ProtocolEvent | undefined {
  if (entry.data === null || !entry.type.startsWith(ENTRY_TYPES)) return undefined;
  return JSON.parse(decoder.decode(entry.data)) as ProtocolEvent;
}

function terminalEventOf(event: ProtocolEvent): TerminalEvent | undefined {
  if (event.phase !== "terminal" || !event.outcome) return undefined;
  const payload = event.payload as Record<string, unknown> | undefined;
  switch (event.outcome) {
    case "succeeded":
      return { outcome: event.outcome, result: payload?.result };
    case "failed":
      return { outcome: event.outcome, error: payload?.error ?? event.error };
    case "canceled":
      return { outcome: event.outcome, reason: payload?.reason as string | undefined };
    case "vetoed":
      return { outcome: event.outcome, reason: payload?.reason as string | undefined };
    case "replaced":
      return {
        outcome: event.outcome,
        result: payload?.result,
        reason: payload?.reason as string | undefined,
      };
    case "deferred":
      return { outcome: event.outcome, retryAfter: payload?.retryAfter as number | undefined };
  }
}

function asWriteFailed(cause: unknown): JournalError {
  return cause instanceof WriteFailed ? cause : new WriteFailed({ cause });
}

function asReadFailed(cause: unknown): JournalError {
  return cause instanceof ReadFailed ? cause : new ReadFailed({ cause });
}
