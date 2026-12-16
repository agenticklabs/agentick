/**
 * Adapter combinators (#183): withRetry / withFallback / tapModel,
 * driven through generate()/generateStream() so the full fold
 * exercises the delegation (buildParams → call/openStream → mapChunk →
 * reconstruct → normalize).
 */

import { describe, expect, it } from "vitest";
import type {
  DecisionModelAdapter,
  EmbeddingModelAdapter,
  ImageModelAdapter,
} from "@agentick/spec";
import { ProviderTimeout } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";

import { generate, generateStream } from "../generate.js";
import { scriptedAdapter } from "../testing/index.js";
import {
  isTransientProviderError,
  tapModel,
  withDeadline,
  withFallback,
  withRankedFallback,
  withRetry,
} from "../combinators.js";

const MESSAGES = [{ role: "user" as const, content: [blocks.text("hi")] }];

describe("withRetry", () => {
  it("retries transient failures then succeeds (non-streaming)", async () => {
    const inner = scriptedAdapter("pong", { provider: "p", failures: 2, tagOutput: true });
    const result = await generate({
      model: withRetry(inner, { attempts: 3, backoffMs: 0 }),
      messages: MESSAGES,
    });
    expect(result.output[0]).toMatchObject({ text: "p:pong" });
    expect(inner.calls()).toBe(3);
  });

  it("does not retry non-transient failures", async () => {
    const inner = scriptedAdapter("x", {
      provider: "p",
      failures: 5,
      cause: () => new Error("bad request: schema"),
      tagOutput: true,
    });
    await expect(
      generate({ model: withRetry(inner, { attempts: 3, backoffMs: 0 }), messages: MESSAGES }),
    ).rejects.toThrow("bad request");
    expect(inner.calls()).toBe(1);
  });

  it("gives up after `attempts` and rethrows the last transient cause", async () => {
    const inner = scriptedAdapter("x", { provider: "p", failures: 99, tagOutput: true });
    await expect(
      generate({ model: withRetry(inner, { attempts: 2, backoffMs: 0 }), messages: MESSAGES }),
    ).rejects.toMatchObject({ status: 429 });
    expect(inner.calls()).toBe(2);
  });

  it("retries the stream OPEN, then the stream serves", async () => {
    const inner = scriptedAdapter("pong", { provider: "p", failures: 1, tagOutput: true });
    const handle = generateStream({
      model: withRetry(inner, { attempts: 2, backoffMs: 0 }),
      messages: MESSAGES,
    });
    for await (const _ of handle.stream) void _;
    expect((await handle.result).output[0]).toMatchObject({ text: "p:pong" });
  });
});

describe("withFallback", () => {
  it("secondary serves when the primary's call fails — normalize is the SERVING adapter's", async () => {
    const primary = scriptedAdapter("a", { provider: "alpha", failures: 99, tagOutput: true });
    const secondary = scriptedAdapter("b", { provider: "beta", failures: 0, tagOutput: true });
    const result = await generate({
      model: withFallback(primary, secondary),
      messages: MESSAGES,
    });
    expect(result.output[0]).toMatchObject({ text: "beta:b" });
  });

  it("a degraded call stamps `fallback` finishMetadata; a healthy one stamps nothing", async () => {
    const primary = scriptedAdapter("a", { provider: "alpha", failures: 99, tagOutput: true });
    const secondary = scriptedAdapter("b", { provider: "beta", failures: 0, tagOutput: true });
    const degraded = await generate({
      model: withFallback(primary, secondary),
      messages: MESSAGES,
    });
    expect(degraded.finishMetadata?.["fallback"]).toMatchObject({ provider: "beta" });

    const healthyPrimary = scriptedAdapter("a", {
      provider: "alpha",
      failures: 0,
      tagOutput: true,
    });
    const healthy = await generate({
      model: withFallback(healthyPrimary, secondary),
      messages: MESSAGES,
    });
    expect(healthy.finishMetadata?.["fallback"]).toBeUndefined();
  });

  it("primary serves when healthy — secondary untouched", async () => {
    const primary = scriptedAdapter("a", { provider: "alpha", failures: 0, tagOutput: true });
    const secondary = scriptedAdapter("b", { provider: "beta", failures: 0, tagOutput: true });
    const result = await generate({
      model: withFallback(primary, secondary),
      messages: MESSAGES,
    });
    expect(result.output[0]).toMatchObject({ text: "alpha:a" });
    expect(secondary.calls()).toBe(0);
  });

  it("streaming failover: secondary's chunks flow through ITS mapChunk/reconstruct", async () => {
    const primary = scriptedAdapter("aaaa", { provider: "alpha", failures: 99, tagOutput: true });
    const secondary = scriptedAdapter("pong", { provider: "beta", failures: 0, tagOutput: true });
    const handle = generateStream({
      model: withFallback(primary, secondary),
      messages: MESSAGES,
    });
    let text = "";
    for await (const d of handle.stream) if (d.type === "content-delta") text += d.delta;
    expect(text).toBe("pong");
    expect((await handle.result).output[0]).toMatchObject({ text: "beta:pong" });
  });

  it("a stream that dies after its first chunk benches the adapter — the retry is served by the next", async () => {
    const healthy = scriptedAdapter("aaaa", {
      provider: "alpha",
      tagOutput: true,
      repeatLast: true,
    });
    const primary = {
      ...healthy,
      openStream: async function* (request: never, signal: AbortSignal | undefined) {
        for await (const chunk of await healthy.openStream!(request, signal)) {
          yield chunk;
          throw Object.assign(new Error("got status: RESOURCE_EXHAUSTED"), { status: 429 });
        }
      },
    };
    const secondary = scriptedAdapter("pong", {
      provider: "beta",
      tagOutput: true,
      repeatLast: true,
    });
    const model = withFallback(withRetry(primary, { backoffMs: 0 }), withRetry(secondary));

    const failed = generateStream({ model, messages: MESSAGES });
    await expect(
      (async () => {
        for await (const _ of failed.stream);
      })(),
    ).rejects.toMatchObject({ status: 429 });
    await failed.result.catch(() => undefined);
    expect(secondary.calls()).toBe(0);

    const retried = generateStream({ model, messages: MESSAGES });
    for await (const _ of retried.stream);
    expect((await retried.result).output[0]).toMatchObject({ text: "beta:pong" });
    expect(healthy.calls()).toBe(1);
  });

  it("never falls back on abort", async () => {
    const ac = new AbortController();
    ac.abort();
    const primary = scriptedAdapter("a", {
      provider: "alpha",
      failures: 99,
      cause: () => new Error("aborted"),
      tagOutput: true,
    });
    const secondary = scriptedAdapter("b", { provider: "beta", failures: 0, tagOutput: true });
    await expect(
      generate({
        model: withFallback(primary, secondary),
        messages: MESSAGES,
        signal: ac.signal,
      }),
    ).rejects.toThrow("aborted");
    expect(secondary.calls()).toBe(0);
  });

  it("exhausted chain rethrows the last cause", async () => {
    await expect(
      generate({
        model: withFallback(
          scriptedAdapter("x", { provider: "a", failures: 99, tagOutput: true }),
          scriptedAdapter("y", { provider: "b", failures: 99, tagOutput: true }),
        ),
        messages: MESSAGES,
      }),
    ).rejects.toMatchObject({ status: 429 });
  });

  it("composes with withRetry (retry per adapter, then fail over)", async () => {
    const primary = scriptedAdapter("a", { provider: "alpha", failures: 99, tagOutput: true });
    const secondary = scriptedAdapter("b", { provider: "beta", failures: 1, tagOutput: true });
    const result = await generate({
      model: withFallback(
        withRetry(primary, { attempts: 2, backoffMs: 0 }),
        withRetry(secondary, { attempts: 2, backoffMs: 0 }),
      ),
      messages: MESSAGES,
    });
    expect(result.output[0]).toMatchObject({ text: "beta:b" });
    expect(primary.calls()).toBe(2);
  });
});

describe("withDeadline", () => {
  /** Accepts the request, then holds it until the attempt is aborted. */
  const held = (provider: string) => {
    const inner = scriptedAdapter("never", { provider, tagOutput: true });
    let abortedWith: unknown;
    let attempts = 0;
    return {
      abortedWith: () => abortedWith,
      attempts: () => attempts,
      adapter: {
        ...inner,
        openStream: async function* (_request: never, signal: AbortSignal | undefined) {
          attempts++;
          await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
          abortedWith = signal?.reason;
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
          yield* [];
        },
      },
    };
  };

  /** First chunk at once, the rest after `laterMs`. */
  const slowAfterStart = (laterMs: number) => {
    const inner = scriptedAdapter("pong", { provider: "alpha", tagOutput: true });
    return {
      ...inner,
      openStream: async function* (request: never, signal: AbortSignal | undefined) {
        let first = true;
        for await (const chunk of await inner.openStream!(request, signal)) {
          if (!first) await new Promise((r) => setTimeout(r, laterMs));
          first = false;
          yield chunk;
        }
      },
    };
  };

  it("aborts a stream that has not started in time with ProviderTimeout", async () => {
    const stalled = held("alpha");
    const handle = generateStream({
      model: withDeadline(stalled.adapter, { firstChunkMs: 20 }),
      messages: MESSAGES,
    });
    await expect(
      (async () => {
        for await (const _ of handle.stream);
      })(),
    ).rejects.toBeInstanceOf(ProviderTimeout);
    await handle.result.catch(() => undefined);
    expect(stalled.abortedWith()).toBeInstanceOf(ProviderTimeout);
  });

  it("a stalled primary falls over to the next adapter without being retried", async () => {
    const stalled = held("alpha");
    const secondary = scriptedAdapter("pong", { provider: "beta", tagOutput: true });
    const model = withFallback(
      withRetry(withDeadline(stalled.adapter, { firstChunkMs: 20 }), { backoffMs: 0 }),
      withRetry(withDeadline(secondary, { firstChunkMs: 20 }), { backoffMs: 0 }),
    );
    const handle = generateStream({ model, messages: MESSAGES });
    for await (const _ of handle.stream);
    expect((await handle.result).output[0]).toMatchObject({ text: "beta:pong" });
    expect(stalled.attempts()).toBe(1);
    expect(secondary.calls()).toBe(1);
  });

  it("bounds only the start: a stream that began in time may run past the deadline", async () => {
    const handle = generateStream({
      model: withDeadline(slowAfterStart(60), { firstChunkMs: 20 }),
      messages: MESSAGES,
    });
    for await (const _ of handle.stream);
    expect((await handle.result).output[0]).toMatchObject({ text: "alpha:pong" });
  });
});

describe("tapModel", () => {
  it("observes call/result/deltas without altering behavior; tap errors are swallowed", async () => {
    const seen = { calls: 0, results: 0, deltas: 0 };
    const model = tapModel(
      scriptedAdapter("pong", { provider: "p", failures: 0, tagOutput: true }),
      {
        onCall: () => {
          seen.calls++;
        },
        onResult: () => {
          seen.results++;
          throw new Error("tap explodes — must be swallowed");
        },
        onDelta: () => {
          seen.deltas++;
        },
      },
    );
    const handle = generateStream({ model, messages: MESSAGES });
    for await (const _ of handle.stream) void _;
    expect((await handle.result).output[0]).toMatchObject({ text: "p:pong" });
    expect(seen.calls).toBe(1);
    expect(seen.results).toBe(1);
    expect(seen.deltas).toBeGreaterThan(0);
  });
});

describe("isTransientProviderError", () => {
  it("classifies 429/5xx/network as transient; 4xx/plain as not", () => {
    expect(isTransientProviderError({ status: 429 })).toBe(true);
    expect(isTransientProviderError({ statusCode: 503 })).toBe(true);
    expect(isTransientProviderError({ code: "ECONNRESET" })).toBe(true);
    expect(isTransientProviderError({ status: 400 })).toBe(false);
    expect(isTransientProviderError(new Error("plain"))).toBe(false);
  });
});

describe("modality families — withRetry / withFallback (ADR 105)", () => {
  const SPEC = "2026-05-08";
  const transient = () => Object.assign(new Error("rate limited"), { status: 429 });

  function imageAdapter(modelId: string, failures: number) {
    let calls = 0;
    const adapter: ImageModelAdapter = {
      provider: "stub",
      target: { kind: "image-model", provider: "stub", modelId },
      async generate() {
        calls++;
        if (calls <= failures) throw transient();
        return { specVersion: SPEC, output: [], images: [{ data: "AA==", mimeType: "image/png" }] };
      },
    };
    return { adapter, calls: () => calls };
  }

  it("withRetry retries a transient image call, then serves", async () => {
    const inner = imageAdapter("img", 2);
    const result = await withRetry(inner.adapter, { attempts: 3, backoffMs: 0 }).generate({
      prompt: "x",
    });
    expect(result.images).toHaveLength(1);
    expect(inner.calls()).toBe(3);
  });

  it("withFallback serves the secondary and stamps finishMetadata.fallback; a healthy primary stamps nothing", async () => {
    const primary = imageAdapter("imagen-4", 99);
    const secondary = imageAdapter("imagen-3", 0);
    const degraded = await withFallback(primary.adapter, secondary.adapter).generate({
      prompt: "x",
    });
    expect(degraded.finishMetadata).toMatchObject({
      fallback: { provider: "stub", modelId: "imagen-3", primary: "imagen-4" },
    });

    const healthy = imageAdapter("imagen-4", 0);
    const fine = await withFallback(healthy.adapter, secondary.adapter).generate({ prompt: "x" });
    expect(fine.finishMetadata?.["fallback"]).toBeUndefined();
  });

  it("embedding adapters get the same combinators", async () => {
    let calls = 0;
    const adapter: EmbeddingModelAdapter = {
      provider: "stub",
      target: { kind: "embedding-model", provider: "stub", modelId: "emb" },
      async embed({ input }) {
        calls++;
        if (calls === 1) throw transient();
        return { specVersion: SPEC, output: [], embeddings: input.map(() => [1]), dimensions: 1 };
      },
    };
    const result = await withRetry(adapter, { backoffMs: 0 }).embed({ input: ["a"] });
    expect(result.embeddings).toEqual([[1]]);
    expect(calls).toBe(2);
  });

  it("decision adapters get the same combinators, answers typed by their questions", async () => {
    const decisionAdapter = (modelId: string, failures: number) => {
      let calls = 0;
      const adapter: DecisionModelAdapter = {
        provider: "stub",
        target: { kind: "decision-model", provider: "stub", modelId },
        async decide(input) {
          calls++;
          if (calls <= failures) throw transient();
          const answers = Object.fromEntries(
            Object.keys(input.questions).map((name) => [name, { type: "noul", probability: 0.9 }]),
          );
          return { specVersion: SPEC, output: [], answers } as never;
        },
      };
      return { adapter, calls: () => calls };
    };
    const questions = { finished: { type: "noul" as const } };

    const flaky = decisionAdapter("decision-2", 1);
    const retried = await withRetry(flaky.adapter, { backoffMs: 0 }).decide({
      state: "x",
      questions,
    });
    expect(retried.answers.finished.probability).toBe(0.9);
    expect(flaky.calls()).toBe(2);

    const down = decisionAdapter("decision-2", 99);
    const backup = decisionAdapter("decision-1", 0);
    const degraded = await withFallback(down.adapter, backup.adapter).decide({
      state: "x",
      questions,
    });
    expect(degraded.finishMetadata).toMatchObject({
      fallback: { provider: "stub", modelId: "decision-1", primary: "decision-2" },
    });
  });
});

describe("withRankedFallback", () => {
  const delay = (ms: number, signal: AbortSignal | undefined) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason);
      });
    });

  /** `inner` with its first chunk held back `startMs`, counting calls. */
  function slowToStart(inner: ReturnType<typeof scriptedAdapter>, startMs: () => number) {
    const seen = { calls: 0 };
    const adapter = {
      ...inner,
      openStream: async (request: never, signal: AbortSignal | undefined) => {
        seen.calls++;
        await delay(startMs(), signal);
        return inner.openStream!(request, signal);
      },
    };
    return { adapter, seen };
  }

  async function streamed(model: Parameters<typeof generateStream>[0]["model"]) {
    const handle = generateStream({ model, messages: MESSAGES });
    for await (const _ of handle.stream) void _;
    return handle.result;
  }

  it("serves from the first model while it is healthy, one attempt at a time", async () => {
    const primary = scriptedAdapter("a", { provider: "alpha", tagOutput: true });
    const secondary = scriptedAdapter("b", { provider: "beta", tagOutput: true });
    const model = withRankedFallback(primary, secondary);

    await streamed(model);
    const second = await streamed(model);

    expect(second.output[0]).toMatchObject({ text: "alpha:a" });
    expect(secondary.calls()).toBe(0);
  });

  it("tries a model that stalled past its deadline last on the next call", async () => {
    const stalled = slowToStart(
      scriptedAdapter("a", { provider: "alpha", tagOutput: true }),
      () => 500,
    );
    const healthy = slowToStart(
      scriptedAdapter("b", { provider: "beta", tagOutput: true }),
      () => 5,
    );
    const model = withRankedFallback(
      withDeadline(stalled.adapter, { firstChunkMs: 20 }),
      healthy.adapter,
    );

    const first = await streamed(model);
    const second = await streamed(model);

    expect(first.output[0]).toMatchObject({ text: "beta:b" });
    expect(second.output[0]).toMatchObject({ text: "beta:b" });
    expect(stalled.seen.calls).toBe(1);
  });

  it("tries a model that failed last on the next call", async () => {
    const failing = scriptedAdapter("a", { provider: "alpha", failures: 1, tagOutput: true });
    const healthy = scriptedAdapter("b", { provider: "beta", tagOutput: true });
    const model = withRankedFallback(failing, healthy);

    await streamed(model);
    const second = await streamed(model);

    expect(second.output[0]).toMatchObject({ text: "beta:b" });
    expect(failing.calls()).toBe(1);
  });

  it("still uses a benched model when nothing else is left", async () => {
    const flaky = scriptedAdapter("a", { provider: "alpha", failures: 1, tagOutput: true });
    const broken = scriptedAdapter("b", { provider: "beta", failures: 99, tagOutput: true });
    const model = withRankedFallback(flaky, broken);

    await expect(streamed(model)).rejects.toMatchObject({ status: 429 });
    const second = await streamed(model);

    expect(second.output[0]).toMatchObject({ text: "alpha:a" });
  });
});
