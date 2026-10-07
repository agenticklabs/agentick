/**
 * Wire error codes.
 *
 * Three ranges:
 *
 *   - **JSON-RPC 2.0 reserved** (-32700 to -32600): parse / envelope errors
 *     defined by the spec.
 *   - **LSP convention** (-32800, -32801): cancellation / content modified.
 *     Borrowed because the LSP / MCP ecosystem treats them as standard.
 *   - **Agentick application codes** (-32000 to -32050): our domain-specific
 *     errors. Codes -32099 to -32051 are the adopter's.
 *
 * `ErrorCode` is a closed `const`. An adopter code becomes legal on
 * {@link WireRpcError} by declaring its `data` shape in `Agentick.ErrorData`.
 */

/**
 * Canonical error code namespace. Use the named constant — never a magic
 * number — so consumers can switch over `code` against the symbolic name.
 */
export const ErrorCode = {
  // ── JSON-RPC 2.0 standard ──────────────────────────────────────────────────
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,

  // ── LSP convention ─────────────────────────────────────────────────────────
  RequestCancelled: -32800,
  ContentModified: -32801,

  // ── Agentick application codes ─────────────────────────────────────────────
  /** Unspecified application error. Use only when nothing more specific fits. */
  AppError: -32000,

  AuthRequired: -32001,
  AuthFailed: -32002,
  Forbidden: -32003,

  SessionNotFound: -32010,
  AppNotFound: -32011,
  SubscriptionNotFound: -32012,

  CursorEvicted: -32020,
  Conflict: -32021,

  ChallengeRequired: -32030,
  TokenExpired: -32031,

  RateLimited: -32040,
  Backpressure: -32050,
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

import type { Cursor } from "../protocol/event-log.js";

/**
 * Structured error `data` shapes by code. A key here is also a legal
 * {@link WireRpcError} code, so an adopter code is declared once:
 *
 * ```ts
 * declare global {
 *   namespace Agentick {
 *     interface ErrorData {
 *       [-32060]: { orderId: string };
 *     }
 *   }
 * }
 * ```
 */
declare global {
  namespace Agentick {
    interface ErrorData {
      [ErrorCode.SessionNotFound]: { readonly appId: string; readonly sessionId: string };
      [ErrorCode.AppNotFound]: { readonly appId: string };
      [ErrorCode.SubscriptionNotFound]: { readonly subscriptionId: string };
      [ErrorCode.CursorEvicted]: {
        readonly requested: Cursor;
        readonly oldestAvailable: Cursor;
      };
      [ErrorCode.ChallengeRequired]: {
        readonly challengeId: string;
        readonly method: string;
        readonly acr?: string;
      };
      [ErrorCode.RateLimited]: {
        readonly retryAfterMs: number;
        readonly limit?: number;
      };
    }
  }
}

export type ErrorData = Agentick.ErrorData;

export type WireErrorCode = ErrorCode | keyof ErrorData;

/** The `data` a code carries: its `ErrorData` row, else an open record. */
export type WireErrorData<C extends WireErrorCode> = C extends keyof ErrorData
  ? ErrorData[C]
  : Readonly<Record<string, unknown>>;

/**
 * Typed throwable for wire-method handlers. Transports map it onto the
 * JSON-RPC error frame verbatim (`code`/`message`/`data`); anything
 * else thrown becomes an opaque `InternalError`. Registered here so the dynamic command lane and porcelain handlers throw
 * ONE shape.
 */
export class WireRpcError<C extends WireErrorCode = WireErrorCode> extends Error {
  readonly code: C;
  readonly data?: WireErrorData<C> | undefined;

  constructor(code: C, message: string, data?: WireErrorData<C>) {
    super(message);
    this.code = code;
    this.data = data;
    this.name = "WireRpcError";
  }

  /** Authorization denial — the caller lacks a grant for the scope. */
  static forbidden(scope: string): WireRpcError {
    return new WireRpcError(ErrorCode.Forbidden, `not authorized for "${scope}"`, { scope });
  }

  /** Authentication required — no principal on an auth-configured gateway. */
  static authRequired(): WireRpcError {
    return new WireRpcError(ErrorCode.AuthRequired, "authentication required");
  }

  /** Unknown or unexposed method — deny-by-default is indistinguishable from absent. */
  static methodNotFound(method: string): WireRpcError {
    return new WireRpcError(ErrorCode.MethodNotFound, `method not found: "${method}"`, {
      method,
    });
  }

  /**
   * Handshake version mismatch — the peer speaks a wire version this build
   * does not. Thrown by BOTH ends: the server when `initialize.params`
   * requests an unknown version, the client when the `initialize` result
   * answers with one. There is no negotiation (one version exists); the
   * connection fails loudly instead of proceeding on a guess.
   */
  static protocolVersionMismatch(received: unknown, expected: string): WireRpcError {
    return new WireRpcError(
      ErrorCode.InvalidParams,
      `unsupported wire protocol version ${JSON.stringify(received)} — this peer speaks "${expected}"`,
      { received, expected },
    );
  }
}
