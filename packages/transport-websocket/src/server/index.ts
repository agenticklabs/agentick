/**
 * `@agentick/transport-websocket/server` — server-side WebSocket
 * adapter that mounts on a `GatewayHarness`.
 *
 * Per-connection state (auth context, active subscriptions, in-flight
 * RPC ids) is a gateway-extension concern — but for now this ships as a plain `websocketServer({ httpServer, gateway })`
 * factory; the `GatewayExtension` wrapper around it is a small follow-up.
 */

export {
  websocketServer,
  type WebSocketServerOptions,
  type WebSocketServerHandle,
} from "./server.js";
export {
  webSocketServerTransport,
  type WebSocketServerTransportConfig,
  type WebSocketServerTransportPortConfig,
} from "./transport.js";
export type { DispatchHost } from "@agentick/transport";
