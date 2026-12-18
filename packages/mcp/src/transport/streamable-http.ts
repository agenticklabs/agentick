/**
 * The SDK's Streamable HTTP client transport, re-exported so a host builds the
 * transport it hands `withMCP` from the SDK version `@agentick/mcp` speaks, with
 * no MCP SDK dependency of its own.
 */

export {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/client";
