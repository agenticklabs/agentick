/**
 * `useModelRegistration` — registers `source` on the mount's model bridge
 * under a per-instance ref and returns the `<model>` host element that
 * declares that ref, with `settings`, in this render's IR (ADR 56).
 */

import * as React from "react";

import type { GenerationSettings } from "@agentick/compiler";
import type { ModelSource, ProviderOptions } from "@agentick/spec";
import { generateId } from "@agentick/utils";

import { useModelBridge } from "./use-model-bridge.js";

export function useModelRegistration(
  source?: ModelSource,
  settings?: GenerationSettings & { readonly providerOptions?: ProviderOptions },
): React.ReactElement {
  const bridge = useModelBridge();
  const [modelRef] = React.useState(generateId);
  React.useEffect(() => {
    if (!bridge || source === undefined) return;
    return bridge.register(modelRef, source);
  }, [bridge, modelRef, source]);
  return React.createElement("model", {
    ...settings,
    ...(source !== undefined ? { modelRef } : {}),
  });
}
