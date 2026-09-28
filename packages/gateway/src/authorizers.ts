/**
 * Bundled `Authorizer` policies, conveniences over the port.
 *
 * The framework stamps the facts an authorizer reads — `principal`, `target`,
 * `targetOwner` — and never installs a policy of its own: a gateway whose
 * transports authenticate refuses to `listen()` until one is passed.
 */

import type { AuthorizeInput, AuthorizeResult, Authorizer } from "@agentick/spec";
import { scopeCovers } from "@agentick/spec";

const ALLOW: AuthorizeResult = { allowed: true };
const deny = (reason: string): AuthorizeResult => ({ allowed: false, reason });

/**
 * The ownership floor the grant-based policies share: a target owned by another
 * principal is refused, and so is one whose owner was lost.
 */
function targetRefusal(input: AuthorizeInput): AuthorizeResult | undefined {
  const owner = input.target?.principal;
  if (owner !== undefined && owner !== input.principal) return deny("target-principal-mismatch");
  if (input.targetOwner === "lost" && input.principal !== undefined) {
    return deny("target-owner-lost");
  }
  return undefined;
}

export interface AllowOptions {
  /**
   * `"own"`: sessions the principal owns, new ones, and calls that name no
   * session; another principal's, an unowned, or a lost-owner session is refused
   * (the local pole keeps unowned ones). `"any"`: every session, other
   * principals' included.
   */
  readonly sessions: "own" | "any";
  /** Scope patterns the call must match (`"session:send"`, `"timeline:*"`). Absent: every method. */
  readonly methods?: readonly string[];
}

export function allow(options: AllowOptions): Authorizer {
  const sessions = options?.sessions;
  if (sessions !== "own" && sessions !== "any") {
    throw new TypeError(`allow() needs sessions: "own" or sessions: "any"`);
  }
  const { methods } = options;
  return {
    backend: `allow-${sessions}`,
    authorize(input) {
      if (methods !== undefined && !methods.some((p) => scopeCovers(p, input.scope))) {
        return Promise.resolve(deny("method-not-allowed"));
      }
      if (sessions === "any") return Promise.resolve(ALLOW);
      const refused = targetRefusal(input);
      if (refused !== undefined) return Promise.resolve(refused);
      if (input.targetOwner === "unowned" && input.principal !== undefined) {
        return Promise.resolve(deny("target-unowned"));
      }
      return Promise.resolve(ALLOW);
    },
  };
}

export interface StaticGrantsOptions {
  /** principal → allowed scope patterns. Absent principals are denied. */
  readonly grants: Readonly<Record<string, readonly string[]>>;
  /** Grants for unauthenticated callers (`principal` undefined). Default: none. */
  readonly anonymous?: readonly string[];
}

/** A principal → scope-pattern table, over the ownership floor. */
export function staticGrants(options: StaticGrantsOptions): Authorizer {
  return {
    backend: "static",
    authorize(input) {
      const refused = targetRefusal(input);
      if (refused !== undefined) return Promise.resolve(refused);
      const patterns =
        input.principal !== undefined
          ? (options.grants[input.principal] ?? [])
          : (options.anonymous ?? []);
      return Promise.resolve(
        patterns.some((p) => scopeCovers(p, input.scope)) ? ALLOW : deny("no-grant"),
      );
    },
  };
}

/**
 * Grants carried by the credential: allow iff a scope claim stamped at ingress
 * (`IngressIdentity.scopes`) covers the requested scope. Same ownership floor.
 */
export function claims(): Authorizer {
  return {
    backend: "claims",
    authorize(input) {
      const refused = targetRefusal(input);
      if (refused !== undefined) return Promise.resolve(refused);
      const held = input.tokenScopes ?? [];
      return Promise.resolve(
        held.some((p) => scopeCovers(p, input.scope)) ? ALLOW : deny("no-claim"),
      );
    },
  };
}
