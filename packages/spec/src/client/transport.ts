/**
 * `ClientTransport` — the contract every transport implementation
 * satisfies. Lives in spec because multiple packages
 * (`@agentick/transport-in-process`, `@agentick/transport-websocket`,
 * `@agentick/transport-http`, `@agentick/transport-unix-socket`,
 * `@agentick/transport-multiplexer`, `@agentick/transport-mcp-client`)
 * implement it; the @agentick/client package consumes it.
 */

import type { Cursor } from "../protocol/event-log.js";
import type { EventQuery } from "../data/events.js";
import type { SubscriptionScope } from "../wire/scope.js";
import type { ProgressNotificationParams, SubscriptionEventParams } from "../wire/notifications.js";
import type { WireMethod, WireParams, WireResult } from "../wire/params.js";
import type { ClientState } from "./state.js";
import type { TransportError } from "./transport-error.js";

/**
 * Event frames delivered by a subscription. Carries the cursor at the
 * event's position so subscribers can record a resume point.
 */
export interface EventFrame<T = unknown> {
  readonly cursor: Cursor;
  readonly envelope: SubscriptionEventParams["envelope"] & { readonly payload?: T };
}

/**
 * Frames a method-bound progress stream emits (from `_meta.progressToken`).
 * Same shape as a subscription event; we surface it through a separate
 * type so transports can distinguish the routing.
 */
export type ProgressFrame = EventFrame;

/**
 * Per-transport capability flags — exposed so selector / multiplexer /
 * extensions can ask "does this transport support X?" without
 * brittle type checks.
 */
export interface TransportCapabilities {
  /** Server can push notifications outside any specific RPC. */
  readonly bidirectional: boolean;
  /** Server can stream notifications during an open RPC (progress). */
  readonly streamingRequest: boolean;
  /** Transport self-reconnects after a drop. */
  readonly reconnectable: boolean;
  /** Future: MessagePack / CBOR binary frames. */
  readonly binaryFrames: boolean;
  /**
   * Media plane — this transport implements the {@link
   * import("../data/media.js").MediaTransport} capability (opaque framed media
   * keyed by `(sessionId, streamId)`). Feature-detected by `@agentick/live`
   * before it opens an uplink/downlink. `false` on transports without a media
   * path (the current default — the in-band network media lane is a native
   * capability of `@agentick/transport-websocket`, a Future direction; the
   * in-process `inProcessLiveMedia` ships in v0).
   */
  readonly media: boolean;
}

/**
 * The transport contract. Stateful — `connect()` opens the wire,
 * `close()` tears down. `request()` issues a single RPC.
 * `subscribe()` opens a persistent cursor-aware stream.
 * `progress()` consumes a method-bound progress stream initiated by
 * a `request` whose params carry `_meta.progressToken`.
 *
 * Transports MUST validate decoded JSON via `validateJsonRpcFrame` /
 * `validateJsonRpcInput` (from `@agentick/spec`) before treating
 * input as a typed frame.
 */
export interface ClientTransport {
  readonly id: string;
  readonly capabilities: TransportCapabilities;
  readonly state: ClientState;

  connect(): Promise<void>;
  close(): Promise<void>;

  /**
   * Issue a single JSON-RPC request. Returns the typed result or
   * throws/rejects with a `TransportError`.
   *
   * When `params._meta.progressToken` is present, the transport
   * forwards matching `notifications/progress` frames to whichever
   * progress stream the client opened via `progress(token)`.
   */
  request<M extends WireMethod>(
    method: M,
    params: WireParams<M>,
    signal?: AbortSignal,
  ): Promise<WireResult<M>>;

  /**
   * Open a persistent subscription. Returns an `AsyncIterable<EventFrame>`
   * + `close()`. The iterable terminates cleanly when:
   *   - the client calls `close()`,
   *   - the server sends `notifications/subscription/closed`,
   *   - the transport closes.
   *
   * Cursor eviction surfaces by throwing a `TransportError` of kind
   * `protocol` (with a `cursorEvicted` cause) from the next iteration
   * — a loud failure, never a silent gap.
   */
  subscribe(scope: SubscriptionScope, query?: EventQuery, fromCursor?: Cursor): SubscriptionStream;

  /**
   * Open a progress stream correlated to an in-flight RPC's
   * progress token. Returns an `AsyncIterable<ProgressFrame>` that
   * completes when the underlying RPC resolves (or fails).
   */
  progress(progressToken: string): ProgressStream;

  /**
   * Observe transport state changes. Returns an unsubscribe.
   */
  onStateChange(handler: (state: ClientState) => void): () => void;
}

export interface SubscriptionStream<T = unknown> extends AsyncIterable<EventFrame<T>> {
  readonly subscriptionId: string;
  /** Resolves once the server has acknowledged the subscribe (its opening snapshot frames are enqueued); rejects if it refused. */
  readonly opened: Promise<void>;
  close(): Promise<void>;
}

export interface ProgressStream extends AsyncIterable<ProgressFrame> {
  readonly progressToken: string;
  close(): Promise<void>;
}

// Re-export for adopter convenience.
export type { TransportError };
export type { ProgressNotificationParams };
