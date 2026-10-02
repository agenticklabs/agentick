/**
 * Every model execution result carries the model that served it and what it
 * cost (usage-cost.md §5), whichever door produced it: `run`, or the
 * `normalize` a streamed tick and a bare call both end on.
 */

import { describe, expect, it } from "vitest";

import type {
  AdapterDelta,
  ExecuteInput,
  ExecutionTarget,
  LanguageModelExecutionResult,
  LanguageModelInput,
  RateCard,
  RenderedTree,
} from "@agentick/spec";
import { SPEC_VERSION } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";
import { withFallback } from "@agentick/model";
import type { LanguageModelAdapter, StreamAccumulatorView } from "@agentick/model";

import { LanguageModelExecutor } from "../language-model-executor.js";

interface StubRaw {
  readonly text: string;
}

/** $3/MTok in, $15/MTok out: 1,000 in + 500 out is 10,500 micros. */
const PRIMARY_CARD: RateCard = {
  id: "stub:primary@2026-07-01",
  currency: "USD",
  perMTok: { input: 3_000_000, output: 15_000_000 },
};
/** $1/MTok in, $1/MTok out: the same usage is 1,500 micros. */
const FALLBACK_CARD: RateCard = {
  id: "stub:fallback@2026-07-01",
  currency: "USD",
  perMTok: { input: 1_000_000, output: 1_000_000 },
};
const USAGE = { inputTokens: 1_000, outputTokens: 500, totalTokens: 1_500 } as const;
const EMPTY_TREE: RenderedTree = { specVersion: SPEC_VERSION, context: { entries: [] } };

function stubAdapter(
  modelId: string,
  options: { rates?: RateCard; fails?: boolean; usage?: boolean } = {},
): LanguageModelAdapter<StubRaw, never> {
  const target: ExecutionTarget = {
    kind: "language-model",
    provider: "stub",
    modelId,
    ...(options.rates !== undefined ? { rates: options.rates } : {}),
  };
  return {
    provider: "stub",
    target,
    streamByDefault: false,
    prepareRequest(_input: ExecuteInput<LanguageModelInput>): unknown {
      return {};
    },
    send(): Promise<StubRaw> {
      return options.fails
        ? Promise.reject(Object.assign(new Error("rate limited"), { status: 429 }))
        : Promise.resolve({ text: modelId });
    },
    async *openStream(): AsyncIterable<never> {},
    mapChunk(): readonly AdapterDelta[] {
      return [];
    },
    reconstructRaw(_accum: StreamAccumulatorView): StubRaw {
      return { text: modelId };
    },
    normalize(raw: StubRaw): LanguageModelExecutionResult {
      return {
        specVersion: SPEC_VERSION,
        output: [blocks.text(raw.text)],
        stopReason: "end",
        ...(options.usage === false ? {} : { usage: { ...USAGE } }),
      };
    },
  };
}

async function executorOver<TRaw, TChunk>(
  adapter: LanguageModelAdapter<TRaw, TChunk>,
): Promise<LanguageModelExecutor<TRaw, TChunk>> {
  const executor = new LanguageModelExecutor<TRaw, TChunk>(
    `settle-${adapter.target.modelId}`,
    new MemoryJournal(),
    new LocalEventBus(),
    new LocalInbox(),
    { adapter },
  );
  await executor.ready;
  return executor;
}

async function ran<TRaw, TChunk>(
  executor: LanguageModelExecutor<TRaw, TChunk>,
): Promise<LanguageModelExecutionResult> {
  const terminal = await executor.run({
    compiled: EMPTY_TREE,
    target: executor.target,
    tools: [],
    scope: { executionId: "settle-e" },
  });
  if (terminal.outcome !== "succeeded") throw new Error(`run ended ${JSON.stringify(terminal)}`);
  return terminal.result;
}

describe("a model execution result carries its model and its cost", () => {
  it("prices the usage at the target's declared rates and names the model", async () => {
    const result = await ran(await executorOver(stubAdapter("primary", { rates: PRIMARY_CARD })));

    expect(result.model).toEqual({ provider: "stub", modelId: "primary" });
    expect(result.cost).toEqual({
      amountMicros: 10_500,
      currency: "USD",
      rateRef: PRIMARY_CARD.id,
    });
  });

  it("stamps no cost when the model declares no rates, and none when no usage was reported", async () => {
    const unrated = await ran(await executorOver(stubAdapter("unrated")));
    expect(unrated.model).toEqual({ provider: "stub", modelId: "unrated" });
    expect(unrated.cost).toBeUndefined();

    const silent = await ran(
      await executorOver(stubAdapter("silent", { rates: PRIMARY_CARD, usage: false })),
    );
    expect(silent.cost).toBeUndefined();
  });

  it("a bare normalize, the door a streamed tick and a reflection end on, stamps the same", async () => {
    const adapter = stubAdapter("primary", { rates: PRIMARY_CARD });
    const executor = await executorOver(adapter);

    const result = await executor.normalize({
      targetOutput: { text: "hi" },
      target: adapter.target,
    });

    expect(result.model).toEqual({ provider: "stub", modelId: "primary" });
    expect(result.cost?.amountMicros).toBe(10_500);
  });
});

describe("when a fallback serves", () => {
  const composite = () =>
    withFallback(
      stubAdapter("primary", { rates: PRIMARY_CARD, fails: true }),
      stubAdapter("fallback", { rates: FALLBACK_CARD }),
    );

  it("the result names the fallback and is priced at ITS rates, not the primary's", async () => {
    const result = await ran(await executorOver(composite()));

    expect(result.model).toEqual({ provider: "stub", modelId: "fallback" });
    expect(result.cost).toEqual({
      amountMicros: 1_500,
      currency: "USD",
      rateRef: FALLBACK_CARD.id,
    });
    expect(result.finishMetadata?.["fallback"]).toMatchObject({
      modelId: "fallback",
      primary: "primary",
    });
  });

  it("the degradation stamp reaches a bare normalize too", async () => {
    const adapter = composite();
    const executor = await executorOver(adapter);
    const raw = await executor.execute({ targetInput: { messages: [] }, target: adapter.target });

    const result = await executor.normalize({ targetOutput: raw, target: adapter.target });

    expect(result.model?.modelId).toBe("fallback");
    expect(result.cost?.rateRef).toBe(FALLBACK_CARD.id);
    expect(result.finishMetadata?.["fallback"]).toMatchObject({ modelId: "fallback" });
  });
});
