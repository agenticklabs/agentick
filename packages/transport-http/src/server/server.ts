/**
 * Streamable HTTP server — per MCP 2025-03-26 spec.
 *
 * Mounts on a Node `http.Server` (caller-supplied — adopters wire
 * `https.Server`, Express's underlying server, or anything else that
 * implements `Server.on("request")`).
 *
 * Routing:
 *
 *   - `POST <path>`  — JSON-RPC request. Response is
 *                       `application/json` for single responses;
 *                       `text/event-stream` when the request carries
 *                       `_meta.progressToken` (server streams
 *                       `notifications/progress` then the final
 *                       response).
 *   - `GET  <path>`  — `Accept: text/event-stream` opens a persistent
 *                       SSE for notifications outside any specific RPC
 *                       (subscription events, auth events).
 *   - `DELETE <path>` — terminates the connection state on the server
 *                        (releases per-connection subscriptions, etc.).
 *
 * Session affinity: server emits `Mcp-Session-Id` on the first
 * response; client echoes it on subsequent requests. Load balancers
 * sticky-route by that header.
 *
 * ## Shared-server citizenship (ownership-aware routing)
 *
 * A single Node `http.Server` may carry MANY `request` listeners — this
 * transport's plus the adopter's framework (Express, a `/health` handler, a
 * second agentick transport on another path). Unlike `upgrade` (first-wins),
 * EVERY `request` listener fires for EVERY request. So a non-matching request
 * (`url` outside our `path`) must be handled by ownership:
 *   - `ownsServer: true` (the `httpServerTransport({ port })` branch created +
 *     owns the listener) — nothing else answers, so we write a `404` and end.
 *   - `ownsServer: false` (attached to an adopter-supplied server; also the
 *     DEFAULT for direct `httpServer(options)` calls, which take `httpServer`
 *     from the caller by definition) — we IGNORE it (return WITHOUT writing),
 *     leaving the adopter's own `request` listener to answer. Writing a 404
 *     here would double-respond against the adopter's framework (a
 *     "headers already sent" clobber) — the same bad-citizen class as the WS
 *     upgrade-destroy bug.
 *
 * @see docs/proposals/v2/blueprint/33-client-and-transports.md
 */

import type { Server as HttpServerNode, IncomingMessage, ServerResponse } from "node:http";
import {
  ErrorCode,
  type AuthSource,
  type IngressIdentity,
  type JsonRpcError,
  type JsonRpcFrame,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from "@agentick/spec";
import {
  authenticateIngress,
  BaseConnectionContext,
  CSRF_HEADER,
  dispatchRequest,
  resolveWebSecurity,
  type DispatchHost,
  type WebSecurityOptions,
} from "@agentick/transport";
import { encodeSseFrame } from "../shared/sse.js";
import { SERVER_DESCRIPTOR } from "./descriptor.js";

export interface HttpServerOptions extends WebSecurityOptions {
  readonly httpServer: HttpServerNode;
  readonly gateway: DispatchHost;
  /**
   * Whether this transport OWNS the `httpServer` (it created + listens on
   * it) or is merely ATTACHED to an adopter-supplied one. Governs
   * non-matching-request behavior: owned → write `404` (nothing else
   * answers); attached → return without writing, leaving the adopter's own
   * `request` listener to answer (every `request` listener fires per
   * request, so a 404 here would double-respond). The `httpServerTransport`
   * wrapper sets this from the config branch it took. DEFAULT `false`: a
   * direct `httpServer(options)` call takes `httpServer` from the caller by
   * definition, so it does not own the server.
   */
  readonly ownsServer?: boolean;
  readonly path?: string;
  /** Idle ping interval on the persistent GET stream (ms). Default 30s. */
  readonly heartbeatIntervalMs?: number;
  /**
   * Ingress authentication (ADR 61) — HTTP is stateless, so this runs
   * PER REQUEST: each POST authenticates from its OWN
   * `Authorization: Bearer ...` header and that request's identity
   * governs only that request's dispatch (no cross-request bleed). The
   * persistent GET stream authenticates at open. Rejection → 401.
   * Omitted = every request is anonymous (the local pole).
   */
  readonly authSource?: AuthSource;
  /**
   * Wall-clock ceiling on the `authSource` call, in milliseconds. Defaults to
   * {@link DEFAULT_INGRESS_AUTHN_TIMEOUT_MS} (10s); `Infinity` opts out.
   * Exceeding it refuses the request with `401` — an authenticator that cannot
   * answer has not admitted the caller, and an unbounded one turns a hung
   * dependency into a hung request.
   */
  readonly authnTimeoutMs?: number;
}

export interface HttpServerHandle {
  close(): Promise<void>;
}

/**
 * The ingress posture, resolved once and threaded to every method handler —
 * `POST`, the `GET` stream open, and `DELETE` all authenticate through the
 * same pair, so they travel together rather than as two parallel parameters
 * that a new handler can forget half of.
 */
interface IngressGate {
  readonly authSource?: AuthSource;
  readonly timeoutMs?: number;
}

const SESSION_ID_HEADER = "mcp-session-id";

export function httpServer(options: HttpServerOptions): HttpServerHandle {
  const path = options.path ?? "/";
  const ownsServer = options.ownsServer ?? false;
  const heartbeatMs = options.heartbeatIntervalMs ?? 30_000;
  const security = resolveWebSecurity(options);
  const ingress: IngressGate = {
    ...(options.authSource !== undefined ? { authSource: options.authSource } : {}),
    ...(options.authnTimeoutMs !== undefined ? { timeoutMs: options.authnTimeoutMs } : {}),
  };

  // Per-session connection state, keyed by session id.
  const sessions = new Map<string, SessionConnection>();

  // ADR 84 §4 — NO `gateway:accept` here. `gateway:accept` is a per-CONNECTION
  // admission seam for connection-oriented transports (WebSocket / Unix socket),
  // fired once when a persistent connection is accepted. HTTP is REQUEST-oriented:
  // there is no persistent connection to admit — each request authenticates its
  // own `Authorization` header, and its admission is the per-request `authorize`
  // path (handled inside `dispatchRequest` via the gateway's `authorizeDispatch`
  // pre-gate + hookable `authorizer:authorize` op). So this transport fires
  // `authorize`, never `accept`.
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = req.url ?? "/";
    if (!url.startsWith(path)) {
      // Non-matching request. Owned server → 404 (nothing else answers).
      // Attached server → IGNORE (return without writing), leaving the
      // adopter's own `request` listener to answer. Every `request` listener
      // fires for every request, so writing a 404 here would double-respond
      // against the adopter's framework.
      if (ownsServer) {
        res.statusCode = 404;
        res.end();
      }
      return;
    }

    // ── Security defaults (STATUS A2 §4c). Host allow-list + cross-site
    // rejection run first (fail closed BEFORE the CSRF token is issued, so a
    // rejected cross-site caller never learns the token). CORS headers are
    // emitted only for an explicitly-allowlisted cross-origin — never `*`.
    const access = security.checkAccess(req);
    if (!access.ok) {
      res.statusCode = access.status ?? 403;
      res.end();
      return;
    }

    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    const cors = security.corsHeadersFor(origin, req);
    if (cors) for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);

    // Issue the per-process CSRF token on every admitted response — the GET
    // notification-stream open is the client's bootstrap handshake; it reads
    // this header and echoes it on mutations.
    if (security.csrfEnabled) res.setHeader(CSRF_HEADER, security.csrfToken);

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    // CSRF gate on mutations (POST / DELETE). GET (read + issuance) is exempt.
    const csrf = security.checkCsrf(req);
    if (!csrf.ok) {
      res.statusCode = csrf.status ?? 403;
      res.end();
      return;
    }

    const sessionId = (req.headers[SESSION_ID_HEADER] as string | undefined) ?? null;

    if (req.method === "POST") {
      void handlePost(req, res, sessions, sessionId, options.gateway, ingress);
      return;
    }
    if (req.method === "GET") {
      const accept = req.headers.accept ?? "";
      if (!accept.includes("text/event-stream")) {
        res.statusCode = 406;
        res.end();
        return;
      }
      void handleGet(req, res, sessions, sessionId, heartbeatMs, options.gateway, ingress);
      return;
    }
    if (req.method === "DELETE") {
      void handleDelete(req, res, sessions, sessionId, options.gateway, ingress);
      return;
    }
    res.statusCode = 405;
    res.end();
  };

  options.httpServer.on("request", handler);

  return {
    async close() {
      options.httpServer.off("request", handler);
      for (const s of sessions.values()) await s.close();
      sessions.clear();
    },
  };
}

// ============================================================================
// SessionConnection — per-session-id server state
// ============================================================================

// HTTP is stateless per request (ADR 61): the per-session-id
// SessionConnection holds ONLY shared fan-out state (subscriptions,
// in-flight registry, notification stream). It deliberately does NOT
// carry an ingress identity — each POST/GET authenticates from its own
// Authorization header and threads that request's identity directly
// into `dispatchRequest`. Caching identity on the connection would let
// one request's principal govern another's dispatch (cross-request
// bleed) — the invariant this transport must never violate.
class SessionConnection extends BaseConnectionContext {
  readonly id: string;
  readonly principal: string | undefined;
  private notificationStream: ServerResponse | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(id: string, gateway: DispatchHost, principal: string | undefined) {
    // Identity is PER REQUEST on HTTP, so the connection carries none; the
    // serving transport is constant, so it does. The opener's principal is
    // kept only to refuse the connection to anyone else.
    super(gateway, undefined, SERVER_DESCRIPTOR);
    this.id = id;
    this.principal = principal;
  }

  attachNotificationStream(res: ServerResponse, heartbeatMs: number): void {
    if (this.notificationStream) {
      try {
        this.notificationStream.end();
      } catch {
        /* swallow */
      }
    }
    this.notificationStream = res;
    res.on("close", () => {
      if (this.notificationStream === res) {
        this.notificationStream = null;
      }
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
    });
    this.heartbeatTimer = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        /* swallow */
      }
    }, heartbeatMs);
  }

  /**
   * HTTP overrides the default notification sink — notifications go on
   * the persistent GET SSE stream rather than the active wire (which
   * for HTTP is the per-RPC POST response).
   */
  override sendNotification(notification: { method: string; params?: unknown }): void {
    if (!this.notificationStream) return;
    try {
      this.notificationStream.write(
        encodeSseFrame({
          jsonrpc: "2.0",
          method: notification.method,
          params: notification.params,
        }),
      );
    } catch {
      /* swallow */
    }
  }

  /**
   * HTTP has no single "outbound wire" — each POST writes its own
   * response. `sendFrame` is unused; we override `sendNotification`
   * to route via the GET stream.
   */
  protected sendFrame(_frame: import("@agentick/spec").JsonRpcFrame): void {
    /* unused for HTTP; sendNotification routes to the GET stream */
  }

  protected closeWire(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.notificationStream) {
      try {
        this.notificationStream.end();
      } catch {
        /* swallow */
      }
      this.notificationStream = null;
    }
  }
}

// ============================================================================
// POST handler — JSON-RPC request → response (single or streaming)
// ============================================================================

async function handlePost(
  req: IncomingMessage,
  res: ServerResponse,
  sessions: Map<string, SessionConnection>,
  sessionIdHeader: string | null,
  gateway: DispatchHost,
  ingress: IngressGate,
): Promise<void> {
  // Authenticate THIS request first (ADR 61 — per-request, header-based,
  // independent of body). A configured AuthSource that rejects → 401.
  // The resulting identity is a request-scoped local — it is threaded
  // into this request's dispatch calls and never stored on the session.
  const authResult = await authenticateHttpRequest(
    req,
    ingress,
    sessionIdHeader ?? undefined,
    gateway,
  );
  if (!authResult.ok) {
    writeUnauthorized(res);
    return;
  }
  const identity = authResult.identity;

  const body = await readBody(req);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    writeJsonError(res, null, {
      code: ErrorCode.ParseError,
      message: "invalid JSON",
    });
    return;
  }

  const sessionId = sessionIdHeader ?? crypto.randomUUID();
  const session = acquire(sessions, sessionId, gateway, identity);
  if (!session) {
    writeNotFound(res);
    return;
  }
  res.setHeader("Mcp-Session-Id", sessionId);

  if (Array.isArray(parsed)) {
    // Batch — respond with a JSON array of responses. Every frame in
    // the batch runs under THIS request's identity.
    const responses: JsonRpcResponse[] = [];
    for (const frame of parsed) {
      const r = await dispatchSingle(frame, session, gateway, identity);
      if (r !== null) responses.push(r);
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(responses));
    return;
  }

  const frame = parsed as JsonRpcFrame;

  // Notifications (no id) — no response. Currently handles
  // notifications/cancelled routing into in-flight aborts.
  if ("method" in frame && !("id" in frame)) {
    if (frame.method === "notifications/cancelled") {
      const params = frame.params as { requestId?: JsonRpcId } | undefined;
      if (params?.requestId !== undefined) {
        session.cancelInFlight(params.requestId);
      }
    }
    res.statusCode = 204;
    res.end();
    return;
  }

  if (!("id" in frame) || !("method" in frame)) {
    writeJsonError(res, null, {
      code: ErrorCode.InvalidRequest,
      message: "frame must be a JSON-RPC request",
    });
    return;
  }

  const request = frame as JsonRpcRequest;
  const params = request.params as { _meta?: { progressToken?: string } } | undefined;
  const isStreaming = typeof params?._meta?.progressToken === "string";

  if (isStreaming) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    // Streaming POST routes progress notifications to THIS response's SSE
    // body (not the GET channel) — the one sink override on top of the
    // connection's default (subscriptions / in-flight still land in the
    // connection's registries).
    const response = await dispatchRequest(
      gateway,
      request,
      {
        ...session.defaultSink(),
        sendNotification: (n) => {
          try {
            res.write(encodeSseFrame({ jsonrpc: "2.0", method: n.method, params: n.params }));
          } catch {
            /* swallow */
          }
        },
      },
      {
        ...(identity !== undefined ? { identity } : {}),
        ...(sessionIdHeader ? { connectionId: sessionIdHeader } : {}),
        server: SERVER_DESCRIPTOR,
      },
    );
    try {
      res.write(encodeSseFrame(response));
      res.end();
    } catch {
      /* swallow */
    }
    return;
  }

  // Non-streaming — single JSON response.
  const response = await dispatchRequest(gateway, request, session.defaultSink(), {
    ...(identity !== undefined ? { identity } : {}),
    ...(sessionIdHeader ? { connectionId: sessionIdHeader } : {}),
    server: SERVER_DESCRIPTOR,
  });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(response));
}

async function dispatchSingle(
  frame: JsonRpcFrame,
  session: SessionConnection,
  gateway: DispatchHost,
  identity: IngressIdentity | undefined,
): Promise<JsonRpcResponse | null> {
  if ("method" in frame && !("id" in frame)) {
    if (frame.method === "notifications/cancelled") {
      const params = frame.params as { requestId?: JsonRpcId } | undefined;
      if (params?.requestId !== undefined) {
        session.cancelInFlight(params.requestId);
      }
    }
    return null;
  }
  if ("id" in frame && "method" in frame) {
    return dispatchRequest(
      gateway,
      frame as JsonRpcRequest,
      session.defaultSink(),
      // A streamable-HTTP session IS this transport's long-lived connection —
      // the same thing a socket is to the WS edge.
      {
        ...(identity !== undefined ? { identity } : {}),
        connectionId: session.id,
        server: SERVER_DESCRIPTOR,
      },
    );
  }
  return null;
}

// ============================================================================
// GET handler — persistent SSE notification channel
// ============================================================================

async function handleGet(
  req: IncomingMessage,
  res: ServerResponse,
  sessions: Map<string, SessionConnection>,
  sessionIdHeader: string | null,
  heartbeatMs: number,
  gateway: DispatchHost,
  ingress: IngressGate,
): Promise<void> {
  // Authenticate at stream-open (ADR 61). The notification stream
  // dispatches no requests, but a configured AuthSource must still gate
  // who may open it — fail closed.
  const authResult = await authenticateHttpRequest(
    req,
    ingress,
    sessionIdHeader ?? undefined,
    gateway,
  );
  if (!authResult.ok) {
    writeUnauthorized(res);
    return;
  }

  const sessionId = sessionIdHeader ?? crypto.randomUUID();
  const session = acquire(sessions, sessionId, gateway, authResult.identity);
  if (!session) {
    writeNotFound(res);
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "Mcp-Session-Id": sessionId,
  });
  // Flush headers + write a leading comment so fetch resolves immediately;
  // without this, Node may not flush until the first real frame arrives,
  // and clients that await the response on connect() hang.
  res.flushHeaders();
  res.write(": connected\n\n");

  session.attachNotificationStream(res, heartbeatMs);
}

// ============================================================================
// DELETE handler — authenticated session teardown
// ============================================================================

/**
 * Release a session's server-side fan-out state (subscriptions, in-flight
 * registry, notification stream).
 *
 * Authenticated like POST and the GET stream open (ADR 61): teardown is a
 * mutation with a real blast radius, so a configured `AuthSource` governs who
 * may perform it. A refused DELETE answers `401` and leaves the session
 * untouched. No `AuthSource` → the local pole, admitted as ever.
 */
async function handleDelete(
  req: IncomingMessage,
  res: ServerResponse,
  sessions: Map<string, SessionConnection>,
  sessionId: string | null,
  gateway: DispatchHost,
  ingress: IngressGate,
): Promise<void> {
  const authResult = await authenticateHttpRequest(req, ingress, sessionId ?? undefined, gateway);
  if (!authResult.ok) {
    writeUnauthorized(res);
    return;
  }

  const session = sessionId ? sessions.get(sessionId) : undefined;
  if (session) {
    if (session.principal !== authResult.identity?.principal) {
      writeNotFound(res);
      return;
    }
    void session.close();
    sessions.delete(session.id);
  }
  res.statusCode = 204;
  res.end();
}

// ============================================================================
// helpers
// ============================================================================

/**
 * Authenticate one HTTP crossing (ADR 61). Extracts the bearer token
 * from THIS request's `Authorization` header and runs the shared
 * ingress helper. Returns `{ ok: false }` on rejection (fail closed);
 * `{ ok: true, identity }` otherwise (identity undefined = local pole).
 */
async function authenticateHttpRequest(
  req: IncomingMessage,
  ingress: IngressGate,
  connectionId: string | undefined,
  host: DispatchHost,
): Promise<{ ok: true; identity?: IngressIdentity } | { ok: false }> {
  const auth = req.headers.authorization;
  const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : undefined;
  try {
    const ctx = await authenticateIngress(
      {
        transportKind: "http",
        credential: {
          kind: "bearer",
          ...(bearer !== undefined ? { token: bearer } : {}),
          headers: req.headers as Record<string, string | undefined>,
        },
        ...(connectionId !== undefined ? { connectionId } : {}),
      },
      ingress.authSource,
      {
        // ADR 92 §Family 1.3 — a refused crossing leaves an audit trace. The
        // edge enriches with the peer address it alone knows; the credential
        // never travels with it.
        // TODO(ADR-92): the web-security origin/host refusal ahead of authn is
        // the other admission gate at this edge and deserves the same
        // visibility (a second `IngressAdmissionFailureClass`).
        onRejected: (failure) =>
          host.emitAdmissionFailure?.(
            req.socket.remoteAddress !== undefined
              ? { ...failure, remoteAddress: req.socket.remoteAddress }
              : failure,
          ),
        // A hung AuthSource would otherwise hold this request open forever.
        ...(ingress.timeoutMs !== undefined ? { timeoutMs: ingress.timeoutMs } : {}),
      },
    );
    return ctx.identity !== undefined ? { ok: true, identity: ctx.identity } : { ok: true };
  } catch {
    return { ok: false };
  }
}

function writeUnauthorized(res: ServerResponse): void {
  res.statusCode = 401;
  res.setHeader("WWW-Authenticate", "Bearer");
  res.end();
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJsonError(res: ServerResponse, id: JsonRpcId | null, error: JsonRpcError): void {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, error }));
}

/** The connection for `sessionId`, opened by this caller; `undefined` when another principal opened it. */
function acquire(
  sessions: Map<string, SessionConnection>,
  sessionId: string,
  gateway: DispatchHost,
  identity: IngressIdentity | undefined,
): SessionConnection | undefined {
  const existing = sessions.get(sessionId);
  if (existing) return existing.principal === identity?.principal ? existing : undefined;
  const created = new SessionConnection(sessionId, gateway, identity?.principal);
  sessions.set(sessionId, created);
  return created;
}

/** Same answer as an unknown id: a foreign connection's existence is not confirmed. */
function writeNotFound(res: ServerResponse): void {
  res.statusCode = 404;
  res.end();
}

export type { DispatchHost };
