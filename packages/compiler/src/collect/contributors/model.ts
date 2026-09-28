/**
 * Model contributor — the `<model>` host element `<Model>` renders. A
 * `modelRef` declares the step's model (ADR 56); every other prop is a
 * generation setting, forwarded by spread so a new `SpecConfig` field flows
 * through — the {@link _conformance} assertion fails `tsc` until it is
 * partitioned.
 */

import type { ProviderOptions, SpecConfig } from "@agentick/spec";
import type { ElementInstance } from "../../host/host-instance.js";
import type { CollectContext, Contributor } from "../contributor.js";
import type { IRFragment } from "../fragments.js";
import { omitUndefined } from "@agentick/utils";
import type { Exhausted, UnhandledSpecKeys } from "./spec-conformance.js";

/** Generation settings a `<Model>` tunes — the whole of {@link SpecConfig}. */
export type GenerationSettings = SpecConfig;

export type ModelProps = GenerationSettings & {
  readonly modelRef?: string;
  readonly providerOptions?: ProviderOptions;
};

type ModelForwarded =
  | "responseFormat"
  | "toolChoice"
  | "maxOutputTokens"
  | "temperature"
  | "topP"
  | "frequencyPenalty"
  | "presencePenalty"
  | "stopSequences"
  | "metadata";
type _conformance = Exhausted<UnhandledSpecKeys<SpecConfig, ModelForwarded, never>>;

export const modelContributor: Contributor = {
  type: "model",
  contribute(instance: ElementInstance, ctx: CollectContext): readonly IRFragment[] {
    const { modelRef, providerOptions, ...settings } = instance.props as unknown as ModelProps;
    const partial: Partial<SpecConfig> = omitUndefined(settings);

    const out: IRFragment[] = [];
    if (modelRef !== undefined) {
      out.push({ kind: "model-declaration", model: { modelRef }, path: ctx.scope.path });
    }
    if (Object.keys(partial).length > 0) out.push({ kind: "spec-config", partial });
    if (providerOptions && Object.keys(providerOptions).length > 0) {
      out.push({ kind: "provider-options", partial: providerOptions });
    }
    return out;
  },
};
