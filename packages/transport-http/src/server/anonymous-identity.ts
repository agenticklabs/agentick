/**
 * `anonymousIdentity()` — a per-browser anonymous principal for demos, as a
 * `fetchServerTransport({ identity })` callback. Each browser gets a random id
 * in a signed, `HttpOnly`, `SameSite=Lax` cookie (`Secure` over https and in
 * production) and becomes the principal `anon:<id>`. Real users need a real
 * identity: clearing cookies makes a browser someone else.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import type { IdentityReply, Identity } from "./fetch-handler.js";

export interface AnonymousIdentityOptions {
  /** HMAC key for the cookie signature. Default: `process.env.AGENTICK_ANONYMOUS_SECRET`. */
  readonly secret?: string;
  /** Cookie name. Default `"agentick_anon"`. */
  readonly cookie?: string;
  /** Silence the warning printed when `NODE_ENV === "production"`. */
  readonly acknowledgeProduction?: boolean;
}

const PRINCIPAL_PREFIX = "anon:";
const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

export function anonymousIdentity(
  options: AnonymousIdentityOptions = {},
): (req: Request, reply: IdentityReply) => Identity {
  const secret = options.secret ?? process.env.AGENTICK_ANONYMOUS_SECRET;
  if (secret === undefined || secret.length === 0) {
    throw new Error(
      "anonymousIdentity: no signing secret. Set AGENTICK_ANONYMOUS_SECRET or pass { secret }.",
    );
  }
  const production = process.env.NODE_ENV === "production";
  if (production && options.acknowledgeProduction !== true) {
    console.warn(
      "anonymousIdentity: every browser is its own anonymous principal and loses its sessions " +
        "when cookies clear. Use your own `identity` for real users, or pass " +
        "{ acknowledgeProduction: true }.",
    );
  }
  const name = options.cookie ?? "agentick_anon";
  const sign = (id: string) => createHmac("sha256", secret).update(id).digest("base64url");

  const verified = (value: string | undefined): string | undefined => {
    const [id, signature] = value?.split(".") ?? [];
    if (id === undefined || signature === undefined) return undefined;
    const expected = Buffer.from(sign(id));
    const presented = Buffer.from(signature);
    return presented.length === expected.length && timingSafeEqual(presented, expected)
      ? id
      : undefined;
  };

  return (req, reply) => {
    let id = verified(readCookie(req, name));
    if (id === undefined) {
      id = randomUUID();
      const secure = production || new URL(req.url).protocol === "https:";
      reply.headers.append(
        "Set-Cookie",
        `${name}=${id}.${sign(id)}; Path=/; Max-Age=${ONE_YEAR_SECONDS}; HttpOnly; SameSite=Lax` +
          (secure ? "; Secure" : ""),
      );
    }
    return { principal: `${PRINCIPAL_PREFIX}${id}`, user: { anonymous: true } };
  };
}

function readCookie(req: Request, name: string): string | undefined {
  for (const pair of (req.headers.get("cookie") ?? "").split(";")) {
    const eq = pair.indexOf("=");
    if (eq !== -1 && pair.slice(0, eq).trim() === name) return pair.slice(eq + 1).trim();
  }
  return undefined;
}
