/**
 * `defineDecisionModelAdapter` — the decision-model family's adapter constructor
 * (ADR 112). A provider writes the wire call; this supplies the framing every
 * provider would otherwise repeat: `specVersion`, the answers as one `json`
 * block on `output` so the result renders without knowing the family, usage as
 * reported, and the resolved model id on `finishMetadata`.
 */

import type {
  DecideInput,
  DecideResult,
  DecisionModelAdapter,
  DecisionQuestions,
  ExecuteErrorChannel,
  ExecutionTarget,
  UsageStats,
} from "@agentick/spec";
import { SPEC_VERSION } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

/** What the provider call returns: the answers, and what it knows about the call. */
export interface DecisionWire<Q extends DecisionQuestions> {
  readonly answers: DecideResult<Q>["answers"];
  readonly usage?: UsageStats;
  /** The model that answered — a versioned id when the request named an alias. */
  readonly model?: string;
}

export interface DecisionModelAdapterDefinition {
  readonly provider: string;
  /** `kind: "decision-model"`. */
  readonly target: ExecutionTarget;
  readonly decide: <Q extends DecisionQuestions>(
    input: DecideInput<Q>,
    signal?: AbortSignal,
  ) => Promise<DecisionWire<Q>>;
  readonly mapProviderError?: (cause: unknown) => ExecuteErrorChannel;
}

export function defineDecisionModelAdapter(
  definition: DecisionModelAdapterDefinition,
): DecisionModelAdapter {
  return Object.freeze({
    provider: definition.provider,
    target: definition.target,
    async decide<const Q extends DecisionQuestions>(
      input: DecideInput<Q>,
      signal?: AbortSignal,
    ): Promise<DecideResult<Q>> {
      const wire = await definition.decide(input, signal);
      return {
        specVersion: SPEC_VERSION,
        output: [blocks.json(wire.answers)],
        answers: wire.answers,
        ...(wire.usage !== undefined ? { usage: wire.usage } : {}),
        ...(wire.model !== undefined ? { finishMetadata: { model: wire.model } } : {}),
      };
    },
    ...(definition.mapProviderError !== undefined
      ? { mapProviderError: definition.mapProviderError }
      : {}),
  });
}
