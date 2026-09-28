/**
 * Streamable HTTP server adapter — mounts on a Node `http.Server` and
 * dispatches JSON-RPC frames to a `GatewayHarness` via the shared
 * `dispatchRequest`.
 */

export {
  httpServer,
  type HttpServerOptions,
  type HttpServerHandle,
  type DispatchHost,
} from "./server.js";
export {
  httpServerTransport,
  type HttpServerTransportConfig,
  type HttpServerTransportPortConfig,
} from "./transport.js";
export {
  anonymousIdentity,
  fetchServerTransport,
  type AnonymousIdentityOptions,
  type FetchHandler,
  type FetchHandlerOptions,
  type FetchServerTransport,
  type Identity,
  type IdentityReply,
} from "./fetch.js";
