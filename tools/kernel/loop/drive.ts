import { omitUndefined } from "@agentick/utils";
import { randomUUID } from "node:crypto";
import type { Collected } from "../compiler/collect.ts";
import { defaultProject, type LanguageModelAdapter } from "@agentick/model";
import { Context } from "../runtime/context.ts";
import { AgentickError, isTag } from "../runtime/errors.ts";
import { Vetoed } from "../runtime/outcome.ts";
import { nursery } from "../runtime/nursery.ts";
import type { Owner } from "../runtime/owner.ts";
import { runChain, type ProcedureOf } from "../runtime/procedure.ts";
import type { Scope } from "../runtime/scope.ts";
import type { Scheduler } from "../scheduler/scheduler.ts";
import { entryId, messageEntry, type ExecutionRecord, type Stores } from "../stores/index.ts";
import {
  executeTool,
  rerunnable,
  type DispatchInput,
  type DispatchOutput,
  type Tool,
  type ToolDefinition,
} from "../tools/tool.ts";
import {
  extractText,
  mergeUsageStats,
  StreamFailed,
  type AdapterDelta,
  type ContentBlock,
  type LanguageModelInput,
  type RenderedTree,
  type LanguageModelStopReason,
  type ToolResultBlock,
  type ToolUseBlock,
  type TurnBoundaryEntry,
  type UsageStats,
} from "@agentick/spec";
import { text, toolResult, toolUse as toolUseBlock } from "@agentick/spec/blocks";
import type { StreamEvent, StreamEventBody } from "../types/stream.ts";
import {
  stopWhenNoToolCalls,
  type DriveInput,
  type Loop,
  type Model,
  type TickInput,
  type TickResult,
} from "./lifecycle.ts";
import { parking, pendingAsks, type Lingering } from "./asks.ts";
import { LeaseLost, Parked, step, type ExecutionHandle } from "./step.ts";

export interface DriveHost {
  readonly scope: Scope;
  readonly stores: Stores;
  readonly model: LanguageModelAdapter;
  readonly maxTicks: number;
  readonly drives: Map<string, Owner>;
  readonly leaseMs: number;
  readonly scheduler: Scheduler;
  readonly lingering: Lingering;
  render(ctx: Context): Promise<Collected>;
  readonly ops: {
    readonly generate: ProcedureOf<typeof Model.Generate>;
    readonly drive: ProcedureOf<typeof Loop.Drive>;
    readonly tick: ProcedureOf<typeof Loop.Tick>;
    readonly dispatch: ProcedureOf<typeof Tool.Dispatch>;
  };
}

export interface ModelOutput {
  readonly content: readonly ContentBlock[];
  readonly stopReason: LanguageModelStopReason | "interrupted";
  readonly status: "sealed" | "interrupted";
  readonly usage?: UsageStats;
}

export interface ExecutionResult {
  readonly executionId: string;
  readonly status: "completed" | "input_required" | "parked";
  readonly ticks: number;
  readonly stopReason: string;
  readonly response: string;
  readonly output: readonly ContentBlock[];
  readonly toolResults: readonly ToolResultBlock[];
}

declare module "../runtime/context.ts" {
  interface ContextExtensions {
    readonly drive?: Run;
    /** The tools this tick's render declared. */
    readonly toolset?: ReadonlyMap<string, ToolDefinition>;
  }
}

interface Run {
  readonly host: DriveHost;
  readonly exec: ExecutionHandle;
  readonly emit: Emit;
}

export const eventTopic = (executionId: string): string => `execution:${executionId}`;
const assistantId = (run: Run, tick: number) => `assistant:${run.exec.id}:${tick}`;

/** One attempt to advance an execution, as the `loop:drive` procedure. Memoized steps are skipped. */
export async function drive(host: DriveHost, exec: ExecutionHandle): Promise<ExecutionResult> {
  const actor = omitUndefined({ actor: exec.record.actor });
  await using scope = host.scope.child(`drive:${exec.id}`, { executionId: exec.id, ...actor });
  const { owner, ctx } = scope;
  host.drives.set(exec.id, owner);
  owner.defer(() => void host.drives.delete(exec.id));
  const renew = () => void exec.renew(host.leaseMs).catch(() => {});
  const heartbeat = setInterval(renew, host.leaseMs / 3).unref();
  owner.defer(() => clearInterval(heartbeat));
  const run: Run = { host, exec, emit: emitter(ctx, exec) };
  return await host.ops.drive({ executionId: exec.id }, Context.derive(ctx, { drive: run }));
}

/**
 * The handler of `Loop.Drive`. Its end work runs in the run the drive's owner already admitted and
 * waits for, so it completes during teardown, when that owner refuses new work.
 */
export async function driveTicks(_input: DriveInput, base: Context): Promise<ExecutionResult> {
  const run = base.drive!;
  const { host, exec, emit } = run;
  const toolResults: ToolResultBlock[] = [];
  let output: ModelOutput | undefined;
  let stopReason: ModelOutput["stopReason"] | "max_ticks" = "end";
  try {
    emit(0, { type: "execution-start" });
    for (let tick = exec.record.tick; ; tick++) {
      await exec.update({ tick, status: "running" });
      const ctx = Context.derive(base, { tick, tickId: `${exec.id}:${tick}` });
      emit(tick, { type: "tick-start", tickIndex: tick });
      const ran = await host.ops.tick({ tick }, ctx);
      output = ran.output;
      toolResults.push(...ran.toolResults);
      if (ran.parked) return park(run, tick, output, toolResults);
      emit(tick, { type: "tick-end", tickIndex: tick, stopReason: output.stopReason });
      stopReason = output.stopReason;
      if (ran.stop) break;
      if (tick + 1 >= host.maxTicks) {
        stopReason = "max_ticks";
        break;
      }
    }
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    const status = base.signal.aborted ? "interrupted" : "failed";
    await endTurn(host.stores, exec, turnEnd(error, status === "interrupted"));
    await exec.release({ status, stopReason: status });
    emit(exec.record.tick, {
      type: "execution-end",
      stopReason: status,
      aborted: status === "interrupted",
    });
    throw error;
  }
  const succeeded = stopReason === "interrupted" ? {} : { stopReason };
  await endTurn(host.stores, exec, { outcome: "succeeded", ...succeeded });
  await exec.release({ status: "completed", stopReason });
  const result: ExecutionResult = {
    executionId: exec.id,
    status: "completed",
    ticks: exec.record.tick + 1,
    stopReason,
    response: extractText(output?.content ?? []),
    output: output?.content ?? [],
    toolResults,
  };
  emit(exec.record.tick, { type: "execution-end", stopReason });
  emit(exec.record.tick, { type: "result", result });
  return result;
}

/** The handler of `Loop.Tick`: render, model, tools; `stopWhenNoToolCalls` decides after. */
export const tick = (input: TickInput, ctx: Context): Promise<TickResult> =>
  runChain([stopWhenNoToolCalls], input, ctx, (i) => runTick(ctx.drive!, ctx, i.tick));

/**
 * The drive ends. With an ask still pending the execution is `input_required`; otherwise it stays
 * `running` without a lease for the clock or the answer that landed meanwhile to re-drive.
 */
async function park(
  run: Run,
  tick: number,
  output: ModelOutput,
  toolResults: readonly ToolResultBlock[],
): Promise<ExecutionResult> {
  const asking = pendingAsks(run.exec.record).length > 0;
  const status: ExecutionRecord["status"] = asking ? "input_required" : "running";
  const stopReason = asking ? "input_required" : "parked";
  await run.exec.release({ status, stopReason });
  run.emit(tick, { type: "execution-end", stopReason });
  return {
    executionId: run.exec.id,
    status: asking ? "input_required" : "parked",
    ticks: tick + 1,
    stopReason,
    response: extractText(output.content),
    output: output.content,
    toolResults,
  };
}

type Boundary = Omit<TurnBoundaryEntry["boundary"], "executionId" | "usage">;

export function turnEnd(error: unknown, aborted: boolean): Boundary {
  if (aborted) return { outcome: "aborted", stopReason: "aborted" };
  if (error instanceof Vetoed) {
    const stopCause = { kind: "vetoed", ...omitUndefined({ reason: error.reason }) } as const;
    return { outcome: "vetoed", stopReason: "vetoed", stopCause };
  }
  const executor = error instanceof StreamFailed ? { stopReason: "executor_failed" as const } : {};
  if (!(error instanceof AgentickError)) return { outcome: "failed", ...executor };
  return { outcome: "failed", stopCause: { kind: "failed", error: error.toJSON() }, ...executor };
}

/** The durable per-execution record, keyed by executionId: a re-drive rewrites it in place. */
export async function endTurn(
  stores: Stores,
  exec: ExecutionHandle,
  boundary: Boundary,
): Promise<void> {
  const sessionId = exec.record.sessionId;
  let usage: UsageStats | undefined;
  for (const entry of await stores.timeline.read(sessionId)) {
    const meta = entry.kind === "message" ? entry.message.metadata : undefined;
    if (meta?.executionId !== exec.id || !meta.usage) continue;
    usage = usage ? mergeUsageStats(usage, meta.usage) : meta.usage;
  }
  const executionId = exec.id;
  const record = { executionId, ...boundary, ...omitUndefined({ usage }) };
  await stores.timeline.put(sessionId, { kind: "boundary", ts: Date.now(), boundary: record });
}

export const toolResultEntry = (
  result: ToolResultBlock,
  metadata: { readonly executionId: string; readonly tick: unknown; readonly synthetic?: boolean },
) =>
  messageEntry({
    id: `tool_result:${metadata.executionId}:${metadata.tick}:${result.toolUseId}`,
    role: "tool",
    content: [result],
    toolCallId: result.toolUseId,
    name: result.name,
    metadata,
  });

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

async function runTick(run: Run, ctx: Context, tick: number): Promise<TickResult> {
  const { host, exec, emit } = run;
  let tools: ReadonlyMap<string, ToolDefinition> = new Map();
  const request = await step(exec, `render:${tick}`, async () => {
    const collected = await host.render(ctx);
    tools = collected.tools;
    return project(host.model, collected.tree);
  });
  if (tools.size < (request.tools?.length ?? 0)) tools = (await host.render(ctx)).tools;
  const scoped = Context.derive(ctx, { toolset: tools });

  return nursery(
    "tools",
    async (n) => {
      const dispatched = new Map<string, Promise<ToolResultBlock | Parked>>();
      const dispatch = (use: ToolUseBlock) => {
        if (dispatched.has(use.toolUseId)) return;
        const result = n.spawn((signal) => {
          const callCtx = Context.derive(scoped, { signal });
          return toolStep(run, callCtx, tick, tools.get(use.name), use).catch(parkedOr);
        });
        result.then(
          (block) =>
            block instanceof Parked || emit(tick, { type: "tool-dispatch-end", result: block }),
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
      const outcomes = settled.map((s, i) =>
        s.status === "fulfilled" ? s.value : interrupted(uses[i]!),
      );
      const toolResults = outcomes.filter((o): o is ToolResultBlock => !(o instanceof Parked));
      for (const result of toolResults) {
        const metadata = { executionId: exec.id, tick };
        await host.stores.timeline.put(exec.record.sessionId, toolResultEntry(result, metadata));
      }
      if (failure) throw failure.error;
      return { output, toolResults, parked: toolResults.length < outcomes.length };
    },
    { parentSignal: ctx.signal },
  );
}

/** The compiled tree becomes the adapter's input: the adapter's own projection, else the canonical one. */
const project = (adapter: LanguageModelAdapter, compiled: RenderedTree): LanguageModelInput =>
  (adapter.project ?? defaultProject)({
    compiled,
    target: adapter.target,
    tools: compiled.declarations?.tools ?? [],
    ...omitUndefined({ providerTools: compiled.declarations?.providerTools }),
  });

/** Chunks are persisted verbatim as they arrive; a completed tool call dispatches at once. */
async function streamModel(
  run: Run,
  ctx: Context,
  tick: number,
  request: LanguageModelInput,
  dispatch: (use: ToolUseBlock) => void,
): Promise<ModelOutput> {
  const { emit } = run;
  const chunks: AdapterDelta[] = [];
  for await (const chunk of await run.host.ops.generate(request, ctx)) {
    chunks.push(chunk);
    await persistAssistant(run, tick, chunks, "streaming");
    if (chunk.type === "content-delta") emit(tick, { type: "content-delta", delta: chunk.delta });
    if (chunk.type === "tool-call") {
      const { callId, name, input } = chunk;
      emit(tick, { type: "tool-call", callId, name, input });
      dispatch(toolUse(chunk));
    }
  }
  return persistAssistant(run, tick, chunks, "sealed");
}

/** The stream died: what reached the timeline is the output, marked interrupted. */
async function recoverModel(run: Run, tick: number): Promise<ModelOutput> {
  const entries = await run.host.stores.timeline.read(run.exec.record.sessionId);
  const entry = entries.find((e) => entryId(e) === assistantId(run, tick));
  const chunks = entry?.kind === "message" ? entry.message.metadata?.["chunks"] : undefined;
  return persistAssistant(run, tick, (chunks ?? []) as AdapterDelta[], "interrupted");
}

async function persistAssistant(
  run: Run,
  tick: number,
  chunks: readonly AdapterDelta[],
  status: "streaming" | ModelOutput["status"],
): Promise<ModelOutput> {
  const content = fold(chunks);
  const finish = chunks.findLast((c) => c.type === "message-end");
  if (content.length > 0) {
    const usage = finish ? { usage: finish.usage } : {};
    const metadata = { executionId: run.exec.id, tick, status, chunks, ...usage };
    const message = { id: assistantId(run, tick), role: "assistant", content, metadata };
    await run.host.stores.timeline.put(run.exec.record.sessionId, messageEntry(message));
  }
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
  const dispatch = async () => modelVisible(await run.host.ops.dispatch.outcome(call, ctx));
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
  const { exec, host, emit } = ctx.drive!;
  const tick = ctx.tick!;
  const facet = {
    callId: call.callId,
    step: <T>(id: string, fn: () => Promise<T>) =>
      step(exec, `tool:${tick}:${call.callId}:${id}`, fn),
  };
  const { elicit, sleep } = parking({
    exec,
    tick,
    callId: call.callId,
    ctx,
    scheduler: host.scheduler,
    lingering: host.lingering,
    raised: (ask) => emit(tick, { type: "ask", ask }),
  });
  return executeTool(ctx.toolset!, call, Object.freeze({ ...ctx, tool: facet, elicit, sleep }));
}

const parkedOr = (error: unknown): Parked => {
  if (error instanceof Parked) return error;
  throw error;
};

const resultBlock = (use: ToolUseBlock, output: DispatchOutput): ToolResultBlock =>
  toolResult(use.toolUseId, use.name, output);

/** A dispatch failure (veto, bad input, handler throw) is the model's to read; a park or an interrupt propagates. */
function modelVisible(outcome: DispatchOutcome): DispatchOutput {
  if (outcome.kind === "succeeded") return outcome.value;
  if (outcome.kind === "interrupted") throw outcome.reason;
  if (isTag(outcome.error, "Parked")) throw outcome.error;
  return { content: [text(`${outcome.error.name}: ${outcome.error.message}`)], isError: true };
}

type DispatchOutcome = Awaited<ReturnType<DriveHost["ops"]["dispatch"]["outcome"]>>;

const interrupted = (use: ToolUseBlock): ToolResultBlock =>
  resultBlock(use, {
    content: [text(`interrupted: ${use.name} may or may not have run`)],
    isError: true,
  });

export const cancelled = (use: ToolUseBlock): ToolResultBlock =>
  resultBlock(use, { content: [text("cancelled: the conversation moved on")], isError: true });

const toolUse = (chunk: Extract<AdapterDelta, { type: "tool-call" }>): ToolUseBlock =>
  toolUseBlock(chunk.callId, chunk.name, chunk.input);

function fold(chunks: readonly AdapterDelta[]): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const chunk of chunks) {
    const last = blocks.at(-1);
    if (chunk.type === "content-delta" && last?.type === "text")
      blocks[blocks.length - 1] = text(last.text + chunk.delta);
    else if (chunk.type === "content-delta") blocks.push(text(chunk.delta));
    else if (chunk.type === "tool-call") blocks.push(toolUse(chunk));
  }
  return blocks;
}
