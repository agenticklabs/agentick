import type { McpServerInfo } from "../client/harness.js";

const SUMMARIZED_CAPABILITIES = [
  "tools",
  "resources",
  "prompts",
  "logging",
  "completions",
  "elicitation",
] as const;

/**
 * One line per connected server, then each server's own `instructions`
 * under its alias, or `undefined` when no server is connected.
 */
export function mcpServersText(infos: readonly McpServerInfo[]): string | undefined {
  if (infos.length === 0) return undefined;
  let out = infos.map(mcpServerLine).join("\n");
  for (const info of infos) {
    const instructions = info.instructions?.trim() ?? "";
    if (instructions === "") continue;
    // The server's headings sit below its own `###`, capped at markdown's six levels.
    const demoted = instructions.replace(/^(#{1,6})(?=\s)/gm, (h) =>
      "#".repeat(Math.min(h.length + 3, 6)),
    );
    out += `\n\n### ${info.serverId} — server instructions\n\n${demoted}`;
  }
  return out;
}

/** One server's summary, keyed by the adopter alias, never the server's self-reported name. */
export function mcpServerLine(info: McpServerInfo): string {
  const impl = info.implementation
    ? `${info.implementation.name} v${info.implementation.version}`
    : "—";
  const caps = SUMMARIZED_CAPABILITIES.filter(
    (k) => info.capabilities?.[k] !== undefined && info.capabilities[k] !== null,
  ).join(", ");
  return `- ${info.serverId} [${info.status.kind}] — ${impl}${caps ? ` — capabilities: ${caps}` : ""}`;
}
