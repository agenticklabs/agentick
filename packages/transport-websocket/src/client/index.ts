/**
 * `@agentick/transport-websocket/client` — WebSocket client
 * `ClientTransport`. Uses `globalThis.WebSocket` by default (Node 22+,
 * browser, Bun, Deno, edge runtimes). Accepts a constructor override
 * for adopters who want `ws` on older Node versions or need custom
 * headers in Node.
 */

export {
  websocket,
  type KeepalivePolicy,
  type ReconnectPolicy,
  type WebSocketTransportOptions,
} from "./transport.js";
