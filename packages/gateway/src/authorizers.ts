/**
 * Bundled `Authorizer` policies (ADR 51 §4.2), conveniences over the port.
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

/**
 * Every call allowed, other principals' sessions included. For single-tenant
 * deployments where authentication decides who may connect at all.
 */
export function allowAll(): Authorizer {
  return {
    backend: "allow-all",
    authorize: () => Promise.resolve(ALLOW),
  };
}

/**
 * A principal may call any wire-exposed method on sessions it owns, create new
 * ones, and call methods that name no session (lists scope their rows to the
 * caller). Refused: another principal's session, an unowned session, and a
 * session whose owner record was lost. The local pole (no principal) keeps
 * today's access to unowned sessions.
 */
export function ownerOnly(): Authorizer {
  return {
    backend: "owner-only",
    authorize(input) {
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
