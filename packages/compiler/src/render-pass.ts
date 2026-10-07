import type { HookBridges, ReconcileDiagnostic, RenderPass } from "@agentick/spec";
import { isAgentContextContributor } from "@agentick/spec";

export interface RecordingRenderPass extends RenderPass {
  readonly diagnostics: readonly ReconcileDiagnostic[];
}

export function createRenderPass(): RecordingRenderPass {
  const records = new Map<object, unknown>();
  const diagnostics: ReconcileDiagnostic[] = [];
  return {
    diagnostics,
    record: <T>(owner: object, create: () => T): T => {
      if (!records.has(owner)) records.set(owner, create());
      return records.get(owner) as T;
    },
    report: (diagnostic) => {
      diagnostics.push(diagnostic);
    },
  };
}

export function commitRenderPass(bridges: HookBridges, pass: RenderPass): void {
  for (const bridge of Object.values(bridges)) {
    if (isAgentContextContributor(bridge)) bridge.commitRender?.(pass);
  }
}
