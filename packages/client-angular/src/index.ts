/**
 * `@agentick/client-angular` — signals over the `@agentick/client` chat store and handles.
 * Logic belongs in the store; this package only adapts subscribe + read to signals and
 * ties lifetimes to `DestroyRef`.
 */

export { fromHandle, injectValue, type Bound, type ValueSource } from "./from-handle.js";
export { injectChat, type ChatRef } from "./inject-chat.js";
export {
  AGENTICK_CLIENT,
  injectConnection,
  provideAgentick,
  type Connection,
  type ProvideAgentickOptions,
} from "./provide-agentick.js";
