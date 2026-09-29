/**
 * The README's examples, compiled against the current exports. `tsc -p
 * tsconfig.json` covers this directory, so this file is the enforcement.
 *
 * Imports stay inside this package's dependency graph: `createGateway` and
 * `createTool` are typed through their spec protocols rather than imported.
 */

import { describe, it } from "vitest";
import type {
  AuthSource,
  GatewayHarnessProtocol,
  IngressIdentity,
  ToolHandlerCtx,
} from "@agentick/spec";
import {
  defineCredentialProvider,
  envCredentialProvider,
  inMemoryCredentialProvider,
} from "../index.js";
import { runCredentialProviderConformance } from "../testing/index.js";

declare const redis: { get(key: string): Promise<string | null> };
declare function verifyYourToken(
  token: string,
): Promise<{ tenant: string; user: string; scopes: readonly string[] }>;
declare const yourAuthService: {
  issueScopedToken(options: { actAs: string; ttl: number }): Promise<string>;
};
declare const gateway: GatewayHarnessProtocol;
declare const API: string;

// ── The five-minute version
const authSource: AuthSource = {
  backend: "acme-sso",
  async authenticate(credential): Promise<IngressIdentity> {
    if (credential.kind !== "bearer" || !credential.token) throw new Error("unauthenticated");
    const claims = await verifyYourToken(credential.token);
    return { principal: `${claims.tenant}:${claims.user}`, scopes: claims.scopes };
  },
};

const acmeTokens = defineCredentialProvider({
  namespace: "acme",
  backend: "redis",
  get: async (key) => (await redis.get(`token:${key}`)) ?? undefined,
});

async function sendInvoice(invoiceId: string, principal: string): Promise<Response> {
  const token = await gateway.credentials.get<string>("acme", principal);
  if (token === undefined) throw new Error(`no acme token for ${principal}`);
  return fetch(`${API}/invoices/${invoiceId}/send`, { headers: { Authorization: token } });
}

// ── The part people get wrong
const invoices = {
  send: (invoiceId: string, principal: string) => sendInvoice(invoiceId, principal),
};

const sendInvoiceHandler = async (
  { invoice_id }: { invoice_id: string },
  { ctx }: { ctx: ToolHandlerCtx },
): Promise<string> => {
  await invoices.send(invoice_id, ctx.principal!);
  return "Sent.";
};

// ── Store or mint
defineCredentialProvider({
  namespace: "acme",
  backend: "redis",
  get: async (principal) => (await redis.get(`token:${principal}`)) ?? undefined,
});

defineCredentialProvider({
  namespace: "acme-impersonation",
  backend: "sts",
  get: (principal) => yourAuthService.issueScopedToken({ actAs: principal, ttl: 300 }),
});

// ── Multi-tenant
defineCredentialProvider({
  namespace: "acme",
  backend: "redis",
  get: async (key, ctx) => {
    if (key !== ctx.principal) return undefined;
    return (await redis.get(`token:${key}`)) ?? undefined;
  },
});

// ── Bringing your own backend
envCredentialProvider({ namespace: "acme" });
inMemoryCredentialProvider({ namespace: "test" });

function proveYourProvider(): void {
  runCredentialProviderConformance({
    label: "acmeTokens",
    factory: () => acmeTokens,
    capabilities: { writable: false, enumerable: false },
  });
}

async function registryVerbs(): Promise<readonly string[]> {
  await gateway.credentials.register(inMemoryCredentialProvider({ namespace: "scratch" }));
  await gateway.credentials.unregister("scratch");
  return gateway.credentials.namespaces;
}

describe("README examples", () => {
  it("compile", () => {
    void authSource;
    void sendInvoiceHandler;
    void proveYourProvider;
    void registryVerbs;
  });
});
