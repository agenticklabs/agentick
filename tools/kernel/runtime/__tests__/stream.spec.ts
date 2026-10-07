import { describe, expect, it } from "vitest";
import { memorySubstrate, rootContext } from "../../substrate/memory.ts";
import { operation, stream } from "../operation.ts";
import { Owner } from "../owner.ts";
import { procedure } from "../procedure.ts";
import { OutputInvalid } from "../schema.ts";
import { anything, schema, tick } from "./fixtures.ts";

const word = schema((v): v is string => typeof v === "string");
const Words = operation("test:words", { surface: "test", input: anything, output: stream(word) });

function setup() {
  const substrate = memorySubstrate();
  const owner = new Owner("root");
  return { owner, journal: substrate.journal, root: rootContext(owner, substrate) };
}

const source = (chunks: readonly unknown[], end?: unknown) =>
  new ReadableStream<string>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk as string);
      if (end === undefined) controller.close();
      else controller.error(end);
    },
  });

async function drain<T>(stream: ReadableStream<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

describe("streaming operations — the end record is written when the stream settles", () => {
  it("close: the record is still open after the handler returns and ends succeeded once the stream closes", async () => {
    const { root, journal } = setup();
    const words = procedure(Words, async () => source(["a", "b"]));
    const out = await words(null, root);
    expect(journal.entries[0]?.outcome).toBeUndefined();
    expect(await drain(out)).toEqual(["a", "b"]);
    expect(journal.entries[0]?.outcome).toEqual({ kind: "succeeded", value: null });
  });

  it("error: a stream that errors ends the record failed with that error", async () => {
    const { root, journal } = setup();
    const broke = new Error("provider down");
    const words = procedure(Words, async () => source(["a"], broke));
    await expect(drain(await words(null, root))).rejects.toBe(broke);
    expect(journal.entries[0]?.outcome).toEqual({ kind: "failed", error: broke });
  });

  it("cancel: a consumer that cancels ends the record interrupted with the cancel reason", async () => {
    const { root, journal } = setup();
    const words = procedure(Words, async () => source(["a", "b", "c"]));
    const reader = (await words(null, root)).getReader();
    await reader.read();
    await reader.cancel("enough");
    expect(journal.entries[0]?.outcome).toEqual({ kind: "interrupted", reason: "enough" });
  });

  it("chunks are not journaled: one start and one end however many chunks the stream yields", async () => {
    const { root, journal } = setup();
    const words = procedure(Words, async () => source(["a", "b", "c", "d"]));
    await drain(await words(null, root));
    expect(journal.entries).toHaveLength(1);
  });

  it("a chunk that fails the declared chunk schema fails the stream and the record with OutputInvalid", async () => {
    const { root, journal } = setup();
    const words = procedure(Words, async () => source(["a", 42]));
    await expect(drain(await words(null, root))).rejects.toBeInstanceOf(OutputInvalid);
    expect(journal.entries[0]?.outcome).toMatchObject({
      kind: "failed",
      error: { name: "OutputInvalid" },
    });
  });

  it("procedure branches on the declaration: a value operation whose handler returns a stream ends at return", async () => {
    const { root, journal } = setup();
    const Value = operation("test:value", { surface: "test", input: anything, output: anything });
    await procedure(Value, async () => source(["a"]))(null, root);
    expect(journal.entries[0]?.outcome).toMatchObject({ kind: "succeeded" });
  });
});

describe("streaming operations — middleware is pipeThrough", () => {
  it("a pipeThrough middleware sees every chunk in order and its flush runs before the end record", async () => {
    const { root, journal } = setup();
    const seen: string[] = [];
    const words = procedure(Words, async () => source(["a", "b"])).use(async (input, _ctx, next) =>
      (await next(input)).pipeThrough(
        new TransformStream<string, string>({
          transform(chunk, controller) {
            seen.push(chunk);
            controller.enqueue(chunk.toUpperCase());
          },
          flush(controller) {
            seen.push(`flush, record open: ${journal.entries[0]?.outcome === undefined}`);
            controller.enqueue("!");
          },
        }),
      ),
    );
    expect(await drain(await words(null, root))).toEqual(["A", "B", "!"]);
    expect(seen).toEqual(["a", "b", "flush, record open: true"]);
    expect(journal.entries[0]?.outcome).toMatchObject({ kind: "succeeded" });
  });
});

describe("streaming operations — cancellation and backpressure are the stream's", () => {
  it("ctx.signal cancels the stream: the source sees the reason, buffered chunks are dropped, the record ends interrupted", async () => {
    const { root, owner, journal } = setup();
    let cancelled: unknown;
    const words = procedure(
      Words,
      async () =>
        new ReadableStream<string>({
          start: (controller) => ["a", "b", "c"].forEach((c) => controller.enqueue(c)),
          cancel: (reason) => void (cancelled = reason),
        }),
    );
    const reader = (await words(null, root)).getReader();
    expect((await reader.read()).value).toBe("a");
    await owner[Symbol.asyncDispose]();
    await expect(reader.read()).rejects.toMatchObject({ name: "OwnerClosed" });
    expect(cancelled).toMatchObject({ name: "OwnerClosed" });
    expect(journal.entries[0]?.outcome).toMatchObject({ kind: "interrupted" });
  });

  it("a slow consumer pauses the producer through highWaterMark", async () => {
    const { root } = setup();
    let produced = 0;
    const words = procedure(
      Words,
      async () =>
        new ReadableStream<string>(
          { pull: (controller) => controller.enqueue(`w${++produced}`) },
          { highWaterMark: 2 },
        ),
    );
    const reader = (await words(null, root)).getReader();
    await reader.read();
    await tick(10);
    expect(produced).toBeLessThanOrEqual(4);
    await reader.cancel();
  });
});
