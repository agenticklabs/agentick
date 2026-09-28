/** @jsxRuntime automatic */
import type { ReactNode } from "react";
import { Project, Section, useBridges } from "@agentick/compiler-react";

import type { McpServerInfo } from "../client/harness.js";
import { mcpServerLine, mcpServersText } from "../integration/server-summary.js";

export interface McpServersProps {
  readonly title?: string;
  /** Replaces the default summary; returning `null` places nothing. */
  readonly children?: (placed: { readonly servers: readonly McpServerInfo[] }) => ReactNode;
}

/** Places the connected MCP servers here, under the `mcpServers` placement key. */
export function McpServers({ title, children }: McpServersProps): ReactNode {
  const servers = useBridges().mcp?.clients.map((client) => client.serverInfo) ?? [];
  const body = children ? children({ servers }) : mcpServersText(servers);
  if (body === undefined || body === null) {
    return <Project projectionKey="mcpServers" />;
  }
  return (
    <Project projectionKey="mcpServers">
      <Section id="mcp-server-info" title={title ?? "Connected MCP servers"}>
        {body}
      </Section>
    </Project>
  );
}

export interface McpServerLineProps {
  readonly server: McpServerInfo;
}

/** One server's default summary line, for a render callback that customizes the others. */
export function McpServerLine({ server }: McpServerLineProps): ReactNode {
  return mcpServerLine(server);
}
