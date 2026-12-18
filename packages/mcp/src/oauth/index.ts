/**
 * OAuth subpath — public re-exports for adopters wiring an MCP client
 * against an OAuth-protected server.
 *
 * ```ts
 * import {
 *   DefaultOAuthProvider,
 *   OAuthCallbackServer,
 *   type OAuthProvider,
 * } from "@agentick/mcp/oauth";
 * ```
 */

export {
  createSDKProvider,
  type OAuthProvider,
  type OAuthClientMetadata,
  type OAuthTokens,
  type OAuthClientInformationMixed,
  type OAuthDiscoveryState,
  type SDKOAuthClientProvider,
} from "./provider.js";

export { DefaultOAuthProvider, type DefaultOAuthProviderOptions } from "./default-provider.js";

export { OAuthCallbackServer, type OAuthCallbackServerOptions } from "./callback-server.js";

/**
 * The SDK's OAuth client surface a host uses when it runs the sign-in itself — discovery,
 * registration, the authorization and refresh grants — so it speaks the SDK version
 * this package speaks without depending on the SDK. A refused refresh is an `OAuthError`
 * whose `code` is `OAuthErrorCode.InvalidGrant`.
 */
export {
  auth,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  registerClient,
  type AuthorizationServerMetadata,
  type FetchLike,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client";
