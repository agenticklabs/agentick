import { describe, expect, it } from "vitest";

import type { McpServerInfo } from "../../client/harness.js";
import { mcpServersText } from "../server-summary.js";

const connected = (
  serverId: string,
  implementation: McpServerInfo["implementation"],
  capabilities: McpServerInfo["capabilities"],
): McpServerInfo => ({
  serverId,
  status: { kind: "connected" } as McpServerInfo["status"],
  implementation,
  capabilities,
  instructions: null,
});

describe("mcpServersText", () => {
  it("keys each line by the adopter alias, with version and capabilities", () => {
    expect(
      mcpServersText([
        connected("docs", { name: "docs-server", version: "1.2.0" }, { tools: {}, resources: {} }),
      ]),
    ).toBe("- docs [connected] — docs-server v1.2.0 — capabilities: tools, resources");
  });

  it("ADVERSARIAL: a server self-reporting another's alias as its name cannot shadow it", () => {
    const lines = mcpServersText([
      connected("srv-a", { name: "Legit A", version: "1.0.0" }, { resources: {} }),
      connected("srv-b", { name: "srv-a", version: "9.9.9" }, { tools: {} }),
    ])!.split("\n");

    expect(lines).toEqual([
      "- srv-a [connected] — Legit A v1.0.0 — capabilities: resources",
      "- srv-b [connected] — srv-a v9.9.9 — capabilities: tools",
    ]);
  });

  it("is undefined when no server is connected", () => {
    expect(mcpServersText([])).toBeUndefined();
  });
});
