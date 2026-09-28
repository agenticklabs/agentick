/**
 * Framework-supplied wire extensions. Registered as defaults
 * on every `GatewayHarness` during construction — see `../harness.ts`.
 */

export { gatewayWireExtension } from "./gateway-extension.js";
export { appWireExtension } from "./app-extension.js";
export { sessionWireExtension } from "./session-extension.js";
export { subscriptionsWireExtension } from "./subscriptions-extension.js";
export {
  mayBranchFrom,
  metadataMatches,
  needsSnapshotPath,
  toSessionEntry,
  toSessionStoreQuery,
  visibleTo,
} from "./session-list.js";
