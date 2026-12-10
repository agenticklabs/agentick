/**
 * The image-model + embedding-model families (ADR 105): the call is a command
 * — it returns the adapter's result, its guard-bag key vetoes it, and a raw
 * provider throw arrives as the typed ExecuteErrorChannel.
 */

import { describe, expect, it } from "vitest";
import type {
  DecisionModelAdapter,
  EmbeddingModelAdapter,
  ImageModelAdapter,
} from "@agentick/spec";
import { SPEC_VERSION, decisions, isExecuteError } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { LocalEventBus, LocalInbox, MemoryJournal } from "@agentick/runtime";

import {
  DecisionModelExecutor,
  EmbeddingModelExecutor,
  ImageModelExecutor,
} from "../modality-executor.js";

const PNG = "iVBORw0KGgo=";

function imageAdapter(calls: unknown[] = []): ImageModelAdapter {
  return {
    provider: "stub",
    target: { kind: "image-model", provider: "stub", modelId: "img-1" },
    async generate(input) {
      calls.push(input);
      return {
        specVersion: SPEC_VERSION,
        output: [blocks.image(blocks.source.base64(PNG, "image/png"))],
        images: [{ data: PNG, mimeType: "image/png" }],
      };
    },
  };
}

function embeddingAdapter(): EmbeddingModelAdapter {
  return {
    provider: "stub",
    target: { kind: "embedding-model", provider: "stub", modelId: "emb-1" },
    async embed(input) {
      return {
        specVersion: SPEC_VERSION,
        output: [],
        embeddings: input.input.map((_, i) => [i, i + 0.5]),
        dimensions: 2,
      };
    },
  };
}

function substrate() {
  return { journal: new MemoryJournal(), bus: new LocalEventBus(), inbox: new LocalInbox() };
}

describe("ImageModelExecutor", () => {
  it("generate runs the adapter through the model:generate_image command", async () => {
    const { journal, bus, inbox } = substrate();
    const calls: unknown[] = [];
    const exec = new ImageModelExecutor("t:images", journal, bus, inbox, {
      adapter: imageAdapter(calls),
    });
    await exec.ready;

    const result = await exec.generate({ prompt: "a red door", count: 2 });

    expect(result.images).toHaveLength(1);
    expect(result.output[0]).toMatchObject({ type: "image" });
    expect(calls[0]).toMatchObject({ prompt: "a red door", count: 2 });
    expect(exec.family).toBe("image-model");
    expect(exec.target.modelId).toBe("img-1");
  });

  it("the guard-bag key vetoes the call before the adapter runs — the policy seam", async () => {
    const { journal, bus, inbox } = substrate();
    const calls: unknown[] = [];
    const exec = new ImageModelExecutor("t:images", journal, bus, inbox, {
      adapter: imageAdapter(calls),
    });
    await exec.ready;
    exec.guard({
      modelGenerateImage: (call) =>
        /nsfw/i.test(call.input.prompt) ? { kind: "veto", reason: "content policy" } : undefined,
    });

    await expect(exec.generate({ prompt: "nsfw thing" })).rejects.toThrow("vetoed");
    expect(calls).toHaveLength(0);
  });

  it("a raw provider throw surfaces as the typed ExecuteErrorChannel", async () => {
    const { journal, bus, inbox } = substrate();
    const exec = new ImageModelExecutor("t:images", journal, bus, inbox, {
      adapter: {
        ...imageAdapter(),
        generate: async () => {
          throw new Error("quota exceeded");
        },
      },
    });
    await exec.ready;

    const err = await exec.generate({ prompt: "x" }).catch((e: unknown) => e);
    // The default mapper files an untyped throw as StreamFailed — a member of
    // the channel, so every consumer's `isExecuteError` narrowing holds.
    expect(isExecuteError(err)).toBe(true);
    expect((err as { _tag: string })._tag).toBe("StreamFailed");
  });
});

describe("EmbeddingModelExecutor", () => {
  it("embed returns one vector per input through the model:embed command", async () => {
    const { journal, bus, inbox } = substrate();
    const exec = new EmbeddingModelExecutor("t:emb", journal, bus, inbox, {
      adapter: embeddingAdapter(),
    });
    await exec.ready;

    const result = await exec.embed({ input: ["a", "b", "c"] });

    expect(result.embeddings).toEqual([
      [0, 0.5],
      [1, 1.5],
      [2, 2.5],
    ]);
    expect(result.dimensions).toBe(2);
    expect(exec.family).toBe("embedding-model");
  });
});

function decisionAdapter(calls: unknown[] = []): DecisionModelAdapter {
  return {
    provider: "stub",
    target: { kind: "decision-model", provider: "stub", modelId: "dec-1" },
    async decide(input) {
      calls.push(input);
      const answers = Object.fromEntries(
        Object.keys(input.questions).map((name) => [name, { type: "noul", probability: 0.9 }]),
      );
      return {
        specVersion: SPEC_VERSION,
        output: [blocks.json(answers)],
        answers: answers as never,
        usage: { inputTokens: 12, outputTokens: 0, totalTokens: 12 },
      };
    },
  };
}

describe("DecisionModelExecutor", () => {
  it("decide runs the adapter through the model:decide command, answers typed from the questions", async () => {
    const { journal, bus, inbox } = substrate();
    const calls: unknown[] = [];
    const exec = new DecisionModelExecutor("t:decisions", journal, bus, inbox, {
      adapter: decisionAdapter(calls),
    });
    await exec.ready;

    const result = await exec.decide({
      state: "refund me",
      questions: { refund: decisions.noul("Refund?") },
    });

    expect(result.answers.refund.probability).toBe(0.9);
    expect(result.output[0]).toMatchObject({ type: "json" });
    expect(calls[0]).toMatchObject({ state: "refund me" });
    expect(exec.family).toBe("decision-model");
    expect(exec.target.modelId).toBe("dec-1");
  });

  it("the guard-bag key vetoes the call before the adapter runs", async () => {
    const { journal, bus, inbox } = substrate();
    const calls: unknown[] = [];
    const exec = new DecisionModelExecutor("t:decisions", journal, bus, inbox, {
      adapter: decisionAdapter(calls),
    });
    await exec.ready;
    exec.guard({
      modelDecide: (call) =>
        Object.keys(call.input.questions).length > 8
          ? { kind: "veto", reason: "too many questions" }
          : undefined,
    });

    const questions = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [`q${i}`, decisions.noul(`Q${i}?`)]),
    );
    await expect(exec.decide({ state: "x", questions })).rejects.toThrow(/vetoed/);
    expect(calls).toHaveLength(0);
  });

  it("a raw provider throw arrives as the typed ExecuteErrorChannel", async () => {
    const { journal, bus, inbox } = substrate();
    const adapter: DecisionModelAdapter = {
      ...decisionAdapter(),
      async decide() {
        throw Object.assign(new Error("rate limited"), { status: 429 });
      },
    };
    const exec = new DecisionModelExecutor("t:decisions", journal, bus, inbox, { adapter });
    await exec.ready;

    const failure = await exec
      .decide({ state: "x", questions: { q: decisions.noul("?") } })
      .catch((e) => e);
    expect(isExecuteError(failure)).toBe(true);
    expect(failure).toMatchObject({ status: 429 });
  });
  it("fails a call whose media the target cannot carry, before the adapter runs", async () => {
    const { journal, bus, inbox } = substrate();
    const calls: unknown[] = [];
    const base = decisionAdapter(calls);
    const adapter: DecisionModelAdapter = {
      ...base,
      target: { ...base.target, capabilities: { media: { image: ["base64"] } } },
    };
    const exec = new DecisionModelExecutor("t:decisions", journal, bus, inbox, { adapter });
    await exec.ready;
    const questions = { receipt: decisions.noul("Is this a receipt?") };
    const photo = blocks.image({ type: "base64", data: "AAAA", mimeType: "image/png" });

    await exec.decide({ state: "x", media: [photo], questions });
    expect(calls).toHaveLength(1);

    const pdf = blocks.document({ type: "base64", data: "AAAA", mimeType: "application/pdf" });
    const failure = await exec.decide({ state: "x", media: [pdf], questions }).catch((e) => e);
    expect(failure).toMatchObject({ _tag: "ProviderRejected" });
    expect(String(failure.message)).toContain("carries no document parts");
    expect(calls).toHaveLength(1);
  });
});
