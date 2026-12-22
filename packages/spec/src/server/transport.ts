/** How a transport lets its connections go. See {@link ServerTransport.drain}. */
export interface DrainOptions {
  /** The window the batches are spread over. */
  readonly overMs: number;
  /** Connections closed per batch: a count, or a share of those open at the start. Default `1`. */
  readonly batch?: number | `${number}%`;
  /** Whether a connection still owed a reply is passed over until it has it. Default `true`. */
  readonly waitForReplies?: boolean;
  /** Stops the drain where it is; the connections left stay open. */
  readonly signal?: AbortSignal;
}

/**
 * `ServerTransport` — the server-side symmetry of {@link ClientTransport}.
 *
 * The client side has a stateful `ClientTransport` that `connect()`s a wire
 * and issues RPCs; the server side has a `ServerTransport` that binds a wire
 * and routes inbound frames into the gateway. Both are the loose seam made
 * uniform: the gateway owns a set of `ServerTransport`s exactly as a client
 * owns a `ClientTransport`.
 *
 * Lives in spec because multiple packages implement it
 * (`@agentick/transport-in-process`, `@agentick/transport-websocket`,
 * `@agentick/transport-http`, `@agentick/transport-unix-socket`),
 * and `@agentick/gateway` consumes it (fans out `listen`/`close`).
 *
 * **Wire config binds at construction, not at `listen()`.** A WS server needs
 * a port/TLS; a Unix socket needs a path; in-process needs nothing. That
 * variance is closed over in each transport's factory — exactly as Node splits
 * `http.createServer(opts)` from `server.listen(port)`. The one thing every
 * transport needs at listen-time that only the gateway can supply is the host
 * ({@link GatewayHarnessProtocol}, the gateway itself), so `listen(host)` is
 * uniform across every transport. Concrete transports route each inbound frame
 * through `dispatchRequest(host, …)` (the wire seam).
 *
 * @see ./transport.ts sibling — the symmetric {@link ClientTransport}
 */

import type { GatewayHarnessProtocol } from "../protocol/gateway-harness.js";

export interface ServerTransport {
  /** Stable transport identity — used in logs and fan-out diagnostics. */
  readonly id: string;

  /**
   * `true` when callers arrive with an identity (an `AuthSource` or identity
   * callback is configured). A gateway refuses to `listen()` with such a
   * transport and no `authorizer`: principals without a policy.
   */
  readonly authenticates?: boolean;

  /**
   * Serve one web-standard request — present on fetch-native transports only.
   * `gateway.handle(req)` routes here.
   */
  handle?(req: Request): Promise<Response>;

  /**
   * Bind the wire and begin accepting connections, routing every inbound
   * frame through `dispatchRequest(host, …)`. The gateway injects itself as
   * the `host` at listen time — that is the one thing only the gateway can
   * supply; all wire-specific config (port/path/tls) is bound at the
   * transport's construction, so it never appears in this signature.
   *
   * Idempotent: a second `listen()` (with the same or a different host) is a
   * safe no-op while already bound.
   */
  listen(host: GatewayHarnessProtocol): Promise<void>;

  /**
   * Hand the clients on: close the connections open now in batches spread
   * evenly over a window, so they reconnect elsewhere a few at a time.
   * Resolves when they are gone, the window ends or `signal` aborts, whichever
   * is first; `close()` ends the rest. Still accepts, so a deployment that
   * turns out not to be going away loses nobody.
   */
  drain?(options: DrainOptions): Promise<void>;

  /**
   * Stop accepting and tear the wire down. Idempotent: closing an unbound or
   * already-closed transport resolves without error.
   */
  close(): Promise<void>;
}
