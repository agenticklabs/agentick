/**
 * `@agentick/gateway/v2` — runtime-root GatewayHarness.
 */

export {
  GatewayHarness,
  type CreateGatewayAppInput,
  type GatewayHarnessOptions,
} from "./harness.js";
export { createGateway } from "./create-gateway.js";
export { createWireExtensionRegistry } from "./wire-registry.js";
export {
  allowAll,
  claims,
  ownerOnly,
  staticGrants,
  type StaticGrantsOptions,
} from "./authorizers.js";
export { AuthorizerRequiredError, PartialDurabilityError } from "./errors.js";
export {
  createCommandsListHandler,
  createDynamicCommandResolver,
  type DynamicCommandResolverOptions,
} from "./dynamic-commands.js";
