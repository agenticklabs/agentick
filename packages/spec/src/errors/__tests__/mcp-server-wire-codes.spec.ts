/**
 * The per-request MCP security rejections carry their JSON-RPC rendering.
 *
 * Pins:
 *   - `code` is the `ErrorCode` entry for the rejection kind, so a JSON-RPC
 *     serializer that reads `code` off a thrown error emits it, not -32603.
 *   - `data` carries the structured detail a client acts on (`reason`,
 *     `retryAfterMs`) and is absent when there is nothing to carry.
 *   - `toJSON()` keeps `code` beside the domain fields.
 */

import { describe, expect, it } from "vitest";

import { ErrorCode } from "../../wire/errors.js";
import { McpServerAuthRejected, McpServerAuthzDenied, McpServerRateLimited } from "../harnesses.js";

describe("MCP security rejections — wire codes", () => {
  it("McpServerRateLimited is RateLimited with retryAfterMs in data", () => {
    const err = new McpServerRateLimited({ retryAfterMs: 1500 });
    expect(err.code).toBe(ErrorCode.RateLimited);
    expect(err.data).toEqual({ retryAfterMs: 1500 });
    expect(err.toJSON()).toMatchObject({
      _tag: "McpServerRateLimited",
      code: -32040,
      retryAfterMs: 1500,
    });
  });

  it("McpServerRateLimited without a retry hint carries no data", () => {
    expect(new McpServerRateLimited().data).toBeUndefined();
  });

  it("McpServerAuthzDenied is Forbidden with the reason in data", () => {
    const err = new McpServerAuthzDenied({ reason: "no role" });
    expect(err.code).toBe(ErrorCode.Forbidden);
    expect(err.data).toEqual({ reason: "no role" });
  });

  it("McpServerAuthRejected is AuthFailed with the reason in data", () => {
    const err = new McpServerAuthRejected({ reason: "bad token" });
    expect(err.code).toBe(ErrorCode.AuthFailed);
    expect(err.data).toEqual({ reason: "bad token" });
  });
});
