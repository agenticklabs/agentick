import type { HookBridges, ReconcileDiagnostic, RenderPass } from "@agentick/spec";
import { isPlacementSource } from "@agentick/spec";

/**
 * `UNPLACED_CONTENT` for every placement source with content whose key no
 * placement in the tree claimed.
 */
export function unplacedContent(
  bridges: HookBridges,
  placed: ReadonlySet<string>,
  pass: RenderPass,
): readonly ReconcileDiagnostic[] {
  const diagnostics: ReconcileDiagnostic[] = [];
  for (const bridge of Object.values(bridges)) {
    if (!isPlacementSource(bridge)) continue;
    const { key } = bridge.placement;
    if (placed.has(key)) continue;
    const unplaced = bridge.placement.unplaced(pass);
    if (unplaced === undefined) continue;
    diagnostics.push({
      severity: "warning",
      code: "UNPLACED_CONTENT",
      message: `${unplaced.message} Place it: \`${key}()\` in a function root, \`<${key[0]!.toUpperCase()}${key.slice(1)} />\` in JSX.`,
      metadata: {
        key,
        count: unplaced.count,
      },
    });
  }
  return diagnostics;
}
