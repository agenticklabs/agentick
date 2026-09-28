import { GatewayError } from "@agentick/spec";

/** `listen()` with an authenticating transport and no `authorizer`: principals without a policy. */
export class AuthorizerRequiredError extends GatewayError {
  readonly _tag = "AuthorizerRequiredError" as const;
  readonly transportId: string;
  constructor(args: { readonly transportId: string }) {
    super(
      `transport "${args.transportId}" authenticates callers and no authorizer was passed to ` +
        "createGateway. Pass one: allowAll() (any authenticated principal may call anything, " +
        "other principals' sessions included), ownerOnly() (each principal reaches its own " +
        "sessions), staticGrants({ grants }), claims(), or your own Authorizer.",
    );
    this.transportId = args.transportId;
  }
}

/**
 * An app on an authenticating gateway keeps session state in a durable store and its
 * session records in memory: a restart keeps the history and loses its owner.
 */
export class PartialDurabilityError extends GatewayError {
  readonly _tag = "PartialDurabilityError" as const;
  readonly appId: string;
  readonly durableSlots: readonly string[];
  constructor(args: { readonly appId: string; readonly durableSlots: readonly string[] }) {
    super(
      `app "${args.appId}" keeps session state in a durable store (${args.durableSlots.join(", ")}) ` +
        "and its session records in memory, so a restart keeps each session's history and " +
        "loses its owner. Pass `sessions: { store }` with a durable SessionStore, e.g. " +
        "postgresSessionStore({ executor: pool }) from @agentick/session-store-postgres.",
    );
    this.appId = args.appId;
    this.durableSlots = args.durableSlots;
  }
}
