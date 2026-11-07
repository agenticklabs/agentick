/**
 * In-process MessageInbox implementation.
 *
 * Address registry + per-messageId idempotency cache. Tell is
 * fire-and-forget with delivery ack (the handler runs concurrently);
 * ask awaits the handler's return value.
 *
 * Idempotency: same `messageId` arriving twice runs the handler exactly
 * once. We fork the handler into a Fiber the first time; a replay while it
 * runs joins that Fiber, a replay after it settled gets the recorded Exit.
 * The cached ack is returned for tell; the cached result for ask. TTL
 * eviction defaults to 10 minutes.
 *
 * A settled entry keeps ONLY the Exit. A completed FiberRuntime is not a
 * small object: it retains its context, its span, and — through Effect's
 * captured span stack trace — the frames of whatever built the message, which
 * for a `compiler:mount` is the session. Ten thousand of those was a
 * gigabyte-scale leak in production.
 */

import { Effect, Exit, Fiber } from "effect";
import type {
  MessageAck,
  MessageEnvelope,
  MessageEnvelopeInput,
  MessageHandler,
  MessageHandlerError,
  MessageInboxFactory,
} from "@agentick/spec";
import {
  AddressNotFound,
  AskTimeout,
  InboxClosed,
  InboxError,
  RoutingFailed,
} from "@agentick/spec";
import type { AskOptions, MessageInbox, Unsubscribe } from "@agentick/spec";

/** Minimal parent-harness shape that `LocalInbox.createFactory` consumes. */
export interface LocalInboxFactoryParent {
  onClose(handler: () => void | Promise<void>): void;
}
import { generateId } from "@agentick/utils";
import { omitUndefined } from "@agentick/utils";

/**
 * Promote a caller's {@link MessageEnvelopeInput} to a full
 * {@link MessageEnvelope}. Stamps `addressedTo`, `messageId` (if not
 * supplied), and `timestamp`.
 */
function stampEnvelope<T>(address: string, input: MessageEnvelopeInput<T>): MessageEnvelope<T> {
  return {
    addressedTo: address,
    type: input.type,
    messageId: input.messageId ?? generateId(),
    timestamp: Date.now(),
    ...omitUndefined({
      from: input.from,
      parentOpId: input.parentOpId,
      correlationId: input.correlationId,
      origin: input.origin,
      payload: input.payload,
    }),
  };
}

interface IdempotencyEntry {
  readonly expiresAt: number;
  /** The handler while it runs; released the moment it settles. */
  fiber?: Fiber.RuntimeFiber<unknown, MessageHandlerError>;
  /** The settled outcome — all a replay needs. */
  exit?: Exit.Exit<unknown, MessageHandlerError>;
  /** Cached ack. */
  readonly ack: MessageAck;
}

export interface LocalInboxOptions {
  /**
   * TTL for idempotency cache entries in milliseconds. Default: 600_000 (10 min).
   */
  readonly idempotencyTtlMs?: number;
  /**
   * Maximum entries kept in the idempotency cache. LRU-evicted past
   * this point. Default: 10_000.
   */
  readonly idempotencyMaxEntries?: number;
  /**
   * Called when a tell-mode handler fails. Default: {@link defaultTellErrorSink},
   * the console. A tell has no caller left to fail, so silence here is a lost
   * failure.
   */
  readonly onTellError?: (
    address: string,
    message: MessageEnvelope,
    error: MessageHandlerError | unknown,
  ) => void;
}

export function defaultTellErrorSink(
  address: string,
  message: MessageEnvelope,
  error: unknown,
): void {
  console.error(`[agentick] inbox handler failed for ${message.type} at ${address}:`, error);
}

export class LocalInbox implements MessageInbox {
  private handlers = new Map<string, MessageHandler<unknown, unknown>>();
  private cache = new Map<string, IdempotencyEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly onTellError: NonNullable<LocalInboxOptions["onTellError"]>;
  private closed = false;

  constructor(options: LocalInboxOptions = {}) {
    this.ttlMs = options.idempotencyTtlMs ?? 600_000;
    this.maxEntries = options.idempotencyMaxEntries ?? 10_000;
    this.onTellError = options.onTellError ?? defaultTellErrorSink;
  }

  /**
   * Build a per-child factory for {@link LocalInbox}. Consumed by any
   * harness's `inbox` slot in the hierarchy. The factory constructs a
   * fresh inbox per call and auto-registers its `close()` on the
   * supplied parent's `onClose`.
   *
   * **Inbox does NOT compose with a parent inbox.** Inboxes are
   * addressable (callers `send` to a named address), not broadcast —
   * fan-in to a parent would misroute messages across tenants.
   * Isolation is the only meaningful semantic, and that's what this
   * factory produces.
   */
  static createFactory<P extends LocalInboxFactoryParent>(
    configFn?: (parent: P) => LocalInboxOptions,
  ): MessageInboxFactory<P> {
    return (parent: P): MessageInbox => {
      const inbox = new LocalInbox(configFn?.(parent));
      parent.onClose(() => inbox.close());
      return inbox;
    };
  }

  /**
   * Static-options sugar over {@link createFactory}. Use when the
   * options are the same for every child (no per-child branching).
   *
   * @example
   * ```ts
   * { inbox: LocalInbox.factory({ idempotencyTtlMs: 60_000 }) }
   * ```
   */
  static factory<P extends LocalInboxFactoryParent>(
    options: LocalInboxOptions = {},
  ): MessageInboxFactory<P> {
    return LocalInbox.createFactory<P>(() => options);
  }

  register<T = unknown, R = unknown>(
    address: string,
    handler: MessageHandler<T, R>,
  ): Effect.Effect<Unsubscribe, InboxError, never> {
    return Effect.suspend((): Effect.Effect<Unsubscribe, InboxError, never> => {
      if (this.closed) {
        return Effect.fail(new InboxClosed());
      }
      if (this.handlers.has(address)) {
        return Effect.fail(
          new RoutingFailed({
            cause: new Error(`address already registered: ${address}`),
          }),
        );
      }
      this.handlers.set(address, handler as MessageHandler<unknown, unknown>);
      const unsub: Unsubscribe = () => {
        const current = this.handlers.get(address);
        if (current === (handler as unknown)) this.handlers.delete(address);
      };
      return Effect.succeed(unsub);
    });
  }

  send<T = unknown>(
    address: string,
    input: MessageEnvelopeInput<T>,
  ): Effect.Effect<MessageAck, InboxError, never> {
    return Effect.suspend((): Effect.Effect<MessageAck, InboxError, never> => {
      if (this.closed) {
        return Effect.fail(new InboxClosed());
      }

      const message = stampEnvelope(address, input);
      const cached = this.lookup(message.messageId);
      if (cached) return Effect.succeed(cached.ack);

      const handler = this.handlers.get(address);
      if (!handler) {
        return Effect.fail(new AddressNotFound({ address }));
      }
      const ack: MessageAck = { messageId: message.messageId, receivedAt: Date.now() };
      const handlerEffect = handler(message as MessageEnvelope<unknown>);

      // Fork the handler so tell semantics deliver-and-return without
      // awaiting the handler. The fiber runs on the global runtime;
      // FiberRefs from the calling context propagate via the fork.
      const fiber = Effect.runFork(handlerEffect);
      // Tell-side: surface failures via onTellError once.
      Effect.runFork(
        Fiber.join(fiber).pipe(
          Effect.catchAll((cause) =>
            Effect.sync(() => {
              this.onTellError(address, message as MessageEnvelope, cause);
            }),
          ),
        ),
      );
      this.remember(message.messageId, ack, fiber);
      return Effect.succeed(ack);
    });
  }

  ask<T = unknown, R = unknown>(
    address: string,
    input: MessageEnvelopeInput<T>,
    options: AskOptions = {},
  ): Effect.Effect<R, InboxError | MessageHandlerError, never> {
    return Effect.suspend((): Effect.Effect<R, InboxError | MessageHandlerError, never> => {
      if (this.closed) {
        return Effect.fail(new InboxClosed());
      }

      const message = stampEnvelope(address, input);
      const cached = this.lookup(message.messageId);
      if (cached) {
        // The handler ran (or is running) once: replay its outcome.
        return replay(cached) as Effect.Effect<R, MessageHandlerError, never>;
      }

      const handler = this.handlers.get(address);
      if (!handler) {
        return Effect.fail(new AddressNotFound({ address }));
      }

      const timeoutMs = options.timeoutMs ?? 30_000;
      const ack: MessageAck = { messageId: message.messageId, receivedAt: Date.now() };

      const handlerEffect = handler(message as MessageEnvelope<unknown>) as Effect.Effect<
        R,
        MessageHandlerError,
        never
      >;
      const fiber = Effect.runFork(handlerEffect);
      this.remember(
        message.messageId,
        ack,
        fiber as Fiber.RuntimeFiber<unknown, MessageHandlerError>,
      );

      return (Fiber.join(fiber) as Effect.Effect<R, MessageHandlerError, never>).pipe(
        Effect.timeoutFail({
          duration: `${timeoutMs} millis`,
          onTimeout: (): InboxError => new AskTimeout({ timeoutMs }),
        }),
        // The timeout fails the join, not the handler; nobody is left to observe it.
        Effect.tapError((error) =>
          error instanceof AskTimeout ? Fiber.interruptFork(fiber) : Effect.void,
        ),
      );
    });
  }

  /** Close inbox: pending iterators terminate, further calls fail. */
  close(): void {
    this.closed = true;
    this.handlers.clear();
    // Interrupt in-flight fibers so handlers don't outlive the inbox.
    for (const entry of this.cache.values()) {
      if (entry.fiber) Effect.runFork(Fiber.interrupt(entry.fiber));
    }
    this.cache.clear();
  }

  /** Diagnostic. */
  registeredAddresses(): readonly string[] {
    return [...this.handlers.keys()];
  }

  /** Diagnostic — idempotency cache size and how many entries still hold a running handler. */
  idempotencyStats(): { readonly entries: number; readonly inFlight: number } {
    let inFlight = 0;
    for (const entry of this.cache.values()) if (entry.fiber) inFlight += 1;
    return { entries: this.cache.size, inFlight };
  }

  // ────────── helpers ──────────

  private lookup(messageId: string): IdempotencyEntry | undefined {
    const entry = this.cache.get(messageId);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      this.cache.delete(messageId);
      return undefined;
    }
    return entry;
  }

  private remember(
    messageId: string,
    ack: MessageAck,
    fiber: Fiber.RuntimeFiber<unknown, MessageHandlerError>,
  ): void {
    this.sweepExpired();
    if (this.cache.size >= this.maxEntries) {
      // Drop the oldest entry (Map preserves insertion order).
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    const entry: IdempotencyEntry = { ack, fiber, expiresAt: Date.now() + this.ttlMs };
    this.cache.set(messageId, entry);
    Effect.runFork(
      Fiber.await(fiber).pipe(
        Effect.tap((exit) =>
          Effect.sync(() => {
            if (entry.fiber !== fiber) return;
            entry.exit = exit;
            entry.fiber = undefined;
          }),
        ),
      ),
    );
  }

  /** Entries are inserted in time order, so the expired ones are all at the front. */
  private sweepExpired(): void {
    const now = Date.now();
    for (const [messageId, entry] of this.cache) {
      if (entry.expiresAt >= now) break;
      this.cache.delete(messageId);
    }
  }
}

function replay(entry: IdempotencyEntry): Effect.Effect<unknown, MessageHandlerError, never> {
  if (entry.exit) return Effect.suspend(() => entry.exit!);
  if (entry.fiber) return Fiber.join(entry.fiber);
  return Effect.die(new Error("idempotency entry without fiber or exit"));
}
