import { randomUUID } from "node:crypto";
import type { Collected } from "../compiler/collect.ts";
import type { ModelAdapter, ModelChunk, ModelRequest } from "../model/adapter.ts";
import { Context, type ExecutionRef } from "../runtime/context.ts";
import { nursery } from "../runtime/nursery.ts";
import { Owner } from "../runtime/owner.ts";
import type { Procedure } from "../runtime/procedure.ts";
import type { Stores } from "../stores/index.ts";
import {
  executeTool,
  rerunnable,
  type DispatchInput,
  type DispatchOutput,
  type ToolDefinition,
} from "../tools/tool.ts";
import {
  text,
  type ContentBlock,
  type ToolResultBlock,
  type ToolUseBlock,
} from "../types/content.ts";
import type { StreamEvent, StreamEventBody } from "../types/stream.ts";
import type { UsageStats } from "../types/usage.ts";
import type {
  ExecutionEndInput,
  ExecutionStartInput,
  TickDecision,
  TickInput,
} from "./lifecycle.ts";
import { step, type ExecutionHandle } from "./step.ts";

export interface DriveHost {
  readonly owner: Owner;
  readonly context: Context;
  readonly stores: Stores;
  readonly model: ModelAdapter;
  readonly maxTicks: number;
  readonly drives: Map<string, Owner>;
  render(ctx: Context): Promise<Collected>;
  readonly ops: {
    readonly start: Procedure<ExecutionStartInput, null>;
    readonly tick: Procedure<TickInput, TickDecision>;
    readonly end: Procedure<ExecutionEndInput, null>;
    readonly dispatch: Procedure<DispatchInput, DispatchOutput>;
  };
}

export interface ModelOutput {
  readonly content: readonly ContentBlock[];
  readonly stopReason: string;
  readonly status: "sealed" | "interrupted";
  readonly usage?: UsageStats;
}

export interface ExecutionResult {
  readonly executionId: string;
  readonly status: "completed";
  readonly ticks: number;
  readonly stopReason: string;
  readonly response: string;
  readonly output: readonly ContentBlock[];
  readonly toolResults: readonly ToolResultBlock[];
}

interface DriveScope {
  readonly exec: ExecutionHandle;
  readonly tick: number;
  readonly tools: ReadonlyMap<string, ToolDefinition>;
}

const DriveScope = Symbol("kernel.drive");

interface Run {
  readonly host: DriveHost;
  readonly exec: ExecutionHandle;
  readonly emit: Emit;
}

export const eventTopic = (executionId: string): string => `execution:${executionId}`;
const assistantId = (run: Run, tick: number) => `assistant:${run.exec.id}:${tick}`;

/** One attempt to advance an execution. Everything memoized on the record is skipped. */
export async function drive(host: DriveHost, exec: ExecutionHandle): Promise<ExecutionResult> {
  await using owner = host.owner.child(`drive:${exec.id}`);
  host.drives.set(exec.id, owner);
  owner.defer(() => void host.drives.delete(exec.id));
  const ref = { id: exec.id, sessionId: exec.record.sessionId, tick: exec.record.tick };
  const base = Context.child(host.context, {
    owner,
    execution: ref,
    ...(exec.record.actor === undefined ? {} : { actor: exec.record.actor }),
  });
  const emit = emitter(base, exec);
  const run: Run = { host, exec, emit };
  const toolResults: ToolResultBlock[] = [];
  let output: ModelOutput | undefined;
  let stopReason = "end";
  try {
    await host.ops.start({ executionId: exec.id }, base);
    emit(0, { type: "execution-start" });
    for (let tick = exec.record.tick; ; tick++) {
      await exec.update({ tick });
      const ctx = Context.child(base, { execution: { ...ref, tick } });
      emit(tick, { type: "tick-start", tickIndex: tick });
      const ran = await runTick(run, ctx, tick);
      output = ran.output;
      toolResults.push(...ran.results);
      // TODO(kernel-2b): a pending ask (step `ask:<tick>:<callId>`) ends the drive `input_required` here.
      const input = { tick, stopReason: output.stopReason, toolCalls: ran.results.length };
      const decision = await host.ops.tick(input, ctx);
      emit(tick, { type: "tick-end", tickIndex: tick, stopReason: output.stopReason });
      stopReason = output.stopReason;
      if (decision.stop) break;
      if (tick + 1 >= host.maxTicks) {
        stopReason = "max_ticks";
        break;
      }
    }
  } catch (error) {
    const status = owner.signal.aborted ? "interrupted" : "failed";
    await exec.update({ status, stopReason: status });
    await end(host, ref, { executionId: exec.id, status, stopReason: status });
    emit(exec.record.tick, {
      type: "execution-end",
      stopReason: status,
      aborted: status === "interrupted",
    });
    throw error;
  }
  await exec.update({ status: "completed", stopReason });
  await end(host, ref, { executionId: exec.id, status: "completed", stopReason });
  const result: ExecutionResult = {
    executionId: exec.id,
    status: "completed",
    ticks: exec.record.tick + 1,
    stopReason,
    response: textOf(output?.content ?? []),
    output: output?.content ?? [],
    toolResults,
  };
  emit(exec.record.tick, { type: "execution-end", stopReason });
  emit(exec.record.tick, { type: "result", result });
  return result;
}

/** Runs during teardown too, when every enclosing owner is already aborted: it gets its own. */
async function end(
  host: DriveHost,
  execution: ExecutionRef,
  input: ExecutionEndInput,
): Promise<void> {
  await using finalizer = new Owner(`end:${execution.id}`);
  await host.ops.end(input, Context.child(host.context, { owner: finalizer, execution }));
}

type Emit = (tick: number, body: StreamEventBody) => void;

function emitter(ctx: Context, exec: ExecutionHandle): Emit {
  let sequence = 0;
  const base = { sessionId: exec.record.sessionId, executionId: exec.id };
  return (tick, body) =>
    ctx.bus.publish(eventTopic(exec.id), {
      ...body,
      ...base,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      tick,
      sequence: ++sequence,
    } satisfies StreamEvent);
}

async function runTick(run: Run, ctx: Context, tick: number) {
  const { host, exec, emit } = run;
  let tools: ReadonlyMap<string, ToolDefinition> = new Map();
  const request = await step(exec, `render:${tick}`, async () => {
    const collected = await host.render(ctx);
    tools = collected.tools;
    return collected.request;
  });
  if (tools.size < request.tools.length) tools = (await host.render(ctx)).tools;
  const scoped = Context.child(ctx, { [DriveScope]: { exec, tick, tools } satisfies DriveScope });

  return nursery(
    "tools",
    async (n) => {
      const dispatched = new Map<string, Promise<ToolResultBlock>>();
      const dispatch = (use: ToolUseBlock) => {
        if (dispatched.has(use.toolUseId)) return;
        const result = n.spawn((signal) => {
          const callCtx = Object.freeze({ ...scoped, signal });
          return toolStep(run, callCtx, tick, tools.get(use.name), use);
        });
        result.then(
          (block) => emit(tick, { type: "tool-dispatch-end", result: block }),
          () => {},
        );
        dispatched.set(use.toolUseId, result);
      };
      let failure: { readonly error: unknown } | undefined;
      const output = await step(
        exec,
        `model:${tick}`,
        () => streamModel(run, ctx, tick, request, dispatch),
        () => recoverModel(run, tick),
      ).catch((error: unknown) => {
        failure = { error };
        return recoverModel(run, tick);
      });
      const uses = output.content.filter((block) => block.type === "tool_use");
      uses.forEach(dispatch);
      const settled = await Promise.allSettled(uses.map((use) => dispatched.get(use.toolUseId)!));
      const results = settled.map((s, i) =>
        s.status === "fulfilled" ? s.value : interrupted(uses[i]!),
      );
      for (const result of results) {
        await host.stores.timeline.put(exec.record.sessionId, {
          id: `tool_result:${exec.id}:${tick}:${result.toolUseId}`,
          kind: "tool_result",
          content: [result],
          metadata: { executionId: exec.id, tick },
        });
      }
      if (failure) throw failure.error;
      return { output, results };
    },
    { parentSignal: ctx.signal },
  );
}

/** Chunks are persisted verbatim as they arrive; a completed tool call dispatches at once. */
async function streamModel(
  run: Run,
  ctx: Context,
  tick: number,
  request: ModelRequest,
  dispatch: (use: ToolUseBlock) => void,
): Promise<ModelOutput> {
  const { emit } = run;
  const chunks: ModelChunk[] = [];
  for await (const chunk of run.host.model.stream(request, ctx.signal)) {
    chunks.push(chunk);
    await persistAssistant(run, tick, chunks, "streaming");
    if (chunk.type === "text_delta") emit(tick, { type: "content-delta", delta: chunk.text });
    if (chunk.type === "tool_use_complete") {
      emit(tick, { type: "tool-call", callId: chunk.id, name: chunk.name, input: chunk.input });
      dispatch(toolUse(chunk));
    }
  }
  return persistAssistant(run, tick, chunks, "sealed");
}

/** The stream died: what reached the timeline is the output, marked interrupted. */
async function recoverModel(run: Run, tick: number): Promise<ModelOutput> {
  const entries = await run.host.stores.timeline.read(run.exec.record.sessionId);
  const entry = entries.find((e) => e.id === assistantId(run, tick));
  const chunks = (entry?.metadata["chunks"] ?? []) as ModelChunk[];
  return persistAssistant(run, tick, chunks, "interrupted");
}

async function persistAssistant(
  run: Run,
  tick: number,
  chunks: readonly ModelChunk[],
  status: "streaming" | ModelOutput["status"],
): Promise<ModelOutput> {
  const content = fold(chunks);
  await run.host.stores.timeline.put(run.exec.record.sessionId, {
    id: assistantId(run, tick),
    kind: "assistant",
    content,
    metadata: { executionId: run.exec.id, tick, status, chunks },
  });
  const finish = chunks.findLast((c) => c.type === "finish");
  return {
    content,
    status: status === "sealed" ? "sealed" : "interrupted",
    stopReason: finish?.stopReason ?? "interrupted",
    ...(finish ? { usage: finish.usage } : {}),
  };
}

function toolStep(
  run: Run,
  ctx: Context,
  tick: number,
  tool: ToolDefinition | undefined,
  use: ToolUseBlock,
): Promise<ToolResultBlock> {
  const call = { callId: use.toolUseId, name: use.name, input: use.input };
  const dispatch = () => run.host.ops.dispatch(call, ctx).catch((e: unknown) => failed(e, ctx));
  const orphan = rerunnable(tool) ? undefined : async () => interrupted(use);
  return step(
    run.exec,
    `tool:${tick}:${use.toolUseId}`,
    async () => resultBlock(use, await dispatch()),
    orphan,
  );
}

/** The handler of `Tool.Dispatch`: runs the tool with the drive's `ctx.tool` facet. */
export function dispatchTool(call: DispatchInput, ctx: Context): Promise<DispatchOutput> {
  const scope = ctx[DriveScope] as DriveScope;
  const facet = {
    callId: call.callId,
    step: <T>(id: string, fn: () => Promise<T>) =>
      step(scope.exec, `tool:${scope.tick}:${call.callId}:${id}`, fn),
  };
  return executeTool(scope.tools.get(call.name), call, Object.freeze({ ...ctx, tool: facet }));
}

const resultBlock = (use: ToolUseBlock, output: DispatchOutput): ToolResultBlock => ({
  type: "tool_result",
  toolUseId: use.toolUseId,
  name: use.name,
  content: output.content,
  ...(output.isError ? { isError: true } : {}),
});

/** A dispatch failure (veto, bad input, handler throw) is the model's to read; cancellation propagates. */
function failed(error: unknown, ctx: Context): DispatchOutput {
  if (ctx.signal.aborted) throw error;
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return { content: [text(message)], isError: true };
}

const interrupted = (use: ToolUseBlock): ToolResultBlock =>
  resultBlock(use, {
    content: [text(`interrupted: ${use.name} may or may not have run`)],
    isError: true,
  });

const toolUse = (chunk: Extract<ModelChunk, { type: "tool_use_complete" }>): ToolUseBlock => ({
  type: "tool_use",
  toolUseId: chunk.id,
  name: chunk.name,
  input: chunk.input,
});

function fold(chunks: readonly ModelChunk[]): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const chunk of chunks) {
    const last = blocks.at(-1);
    if (chunk.type === "text_delta" && last?.type === "text")
      blocks[blocks.length - 1] = text(last.text + chunk.text);
    else if (chunk.type === "text_delta") blocks.push(text(chunk.text));
    else if (chunk.type === "tool_use_complete") blocks.push(toolUse(chunk));
  }
  return blocks;
}

const textOf = (content: readonly ContentBlock[]): string =>
  content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
