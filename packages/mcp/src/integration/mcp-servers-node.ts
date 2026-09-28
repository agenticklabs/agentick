import type { AgentDeferred, AgentNodes } from "@agentick/spec";
import { deferred, element } from "@agentick/spec";

import type { McpServerInfo } from "../client/harness.js";
import { mcpServersText } from "./server-summary.js";

export interface McpServersOptions {
  readonly title?: string;
  /** Replaces the default summary; returning `null` places nothing. */
  readonly render?: (placed: { readonly servers: readonly McpServerInfo[] }) => AgentNodes;
}

/** Places the connected MCP servers here, under the `mcpServers` placement key. */
export function mcpServers(options: McpServersOptions = {}): AgentDeferred {
  return deferred("mcpServers", (ctx) => {
    const servers = ctx.bridges.mcp?.clients.map((client) => client.serverInfo) ?? [];
    const body = options.render ? options.render({ servers }) : mcpServersText(servers);
    if (body === undefined || body === null) {
      return element("project", { projectionKey: "mcpServers" });
    }
    return element(
      "project",
      { projectionKey: "mcpServers" },
      element(
        "section",
        {
          id: "mcp-server-info",
          title: options.title ?? "Connected MCP servers",
        },
        body,
      ),
    );
  });
}

/** `mcpServers()` as an agentick JSX component; `children` is the render callback. */
export function McpServers({
  children,
  ...options
}: Omit<McpServersOptions, "render"> & {
  readonly children?: McpServersOptions["render"];
}): AgentDeferred {
  return mcpServers(children === undefined ? options : { ...options, render: children });
}
