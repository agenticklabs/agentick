import { foldProgress, type ProgressStates } from "@agentick/client-core";
import type { ContentBlock, ProgressToken, StreamEvent, ToolPresentation } from "@agentick/spec";
import { omitUndefined } from "@agentick/utils";

import { blockToPart } from "./parts.js";
import {
  announce,
  blankCall,
  isInternalBlock,
  isInternalDispatch,
  parseArguments,
  present,
  TERMINAL_STATES,
  toResult,
} from "./tool-call-part.js";
import type {
  ChatPart,
  RunEnd,
  RunSnapshot,
  SpawnedChild,
  ToolCallPart,
  TurnTick,
} from "./types.js";

type Slot =
  | { readonly kind: "buffer"; readonly type: string; text: string }
  | { readonly kind: "block"; readonly block: ContentBlock }
  | {
      readonly kind: "custom";
      readonly tag: string;
      readonly attrs: Readonly<Record<string, string>>;
      content: string;
      summarized: boolean;
    }
  | { readonly kind: "call"; readonly callId: string };

interface Bucket {
  readonly calls: Map<string, ToolCallPart>;
  readonly internal: Set<string>;
  readonly args: Map<string, { readonly name: string; json: string }>;
  /** Calls whose `tool-dispatch-end` outcome landed; it outranks the boolean on `tool-dispatch`. */
  readonly outcomes: Set<string>;
}

const newBucket = (): Bucket => ({
  calls: new Map(),
  internal: new Set(),
  args: new Map(),
  outcomes: new Set(),
});

export interface RunFoldOptions {
  /** The session the run belongs to; events from any other session are a descendant's. */
  readonly sessionId: string;
  readonly order: number;
}

/** A reducer over one execution's `StreamEvent`s. `apply` returns whether anything changed. */
export interface RunFold {
  readonly executionId: string | undefined;
  readonly settled: boolean;
  apply(event: StreamEvent): boolean;
  /** The stream ended without a terminal. `detached` when the wire died under it. */
  settle(end: RunEnd | undefined, detached: boolean): boolean;
  snapshot(): RunSnapshot;
}

export function createRunFold(options: RunFoldOptions): RunFold {
  const ticksContent = new Map<number, Map<string, Slot>>();
  const root = newBucket();
  const spawns = new Map<string, Bucket>();
  const ticks = new Map<number, TurnTick>();
  const children = new Map<string, SpawnedChild>();
  const highestSequence = new Map<string, number>();
  const openCustom = new Map<string, string>();
  let customCount = 0;
  let progress: ProgressStates = new Map();
  const reportedBy = new Map<string, Set<ProgressToken>>();
  let executionId: string | undefined;
  let settled = false;
  let detached = false;
  let end: RunEnd | undefined;
  let cached: RunSnapshot | undefined;

  const slotsFor = (tick: number): Map<string, Slot> => {
    let slots = ticksContent.get(tick);
    if (slots === undefined) {
      slots = new Map();
      ticksContent.set(tick, slots);
    }
    return slots;
  };

  /** `undefined` when the address already holds a summarized block: a late delta is dropped. */
  const bufferFor = (tick: number, blockIndex: number, type: string) => {
    const slots = slotsFor(tick);
    const key = `b${blockIndex}`;
    const existing = slots.get(key);
    if (existing !== undefined) return existing.kind === "buffer" ? existing : undefined;
    const created = { kind: "buffer" as const, type, text: "" };
    slots.set(key, created);
    return created;
  };

  const anchorCall = (tick: number, callId: string): void => {
    slotsFor(tick).set(`t${callId}`, { kind: "call", callId });
  };

  const update = (
    bucket: Bucket,
    callId: string,
    name: string,
    change: (part: ToolCallPart) => ToolCallPart,
  ): void => {
    bucket.calls.set(callId, change(bucket.calls.get(callId) ?? blankCall(callId, name)));
  };

  const markInternal = (bucket: Bucket, callId: string, internal: boolean): void => {
    if (internal) bucket.internal.add(callId);
  };

  const applyInput = (
    bucket: Bucket,
    callId: string,
    name: string,
    input: Readonly<Record<string, unknown>>,
  ): void => update(bucket, callId, name, (part) => announce(part, name, input));

  const flushArgs = (bucket: Bucket): void => {
    for (const [callId, buffered] of bucket.args) {
      applyInput(bucket, callId, buffered.name, parseArguments(buffered.json));
    }
    bucket.args.clear();
  };

  const flushAllArgs = (): void => {
    flushArgs(root);
    for (const bucket of spawns.values()) flushArgs(bucket);
  };

  const bucketFor = (sessionId: string): Bucket => {
    let bucket = spawns.get(sessionId);
    if (bucket === undefined) {
      bucket = newBucket();
      spawns.set(sessionId, bucket);
    }
    return bucket;
  };

  const withPresentation = (presentation: ToolPresentation | undefined) => (part: ToolCallPart) =>
    present(part, presentation);

  const foldCalls = (event: StreamEvent, bucket: Bucket): boolean => {
    switch (event.type) {
      case "tool-call-start":
        markInternal(bucket, event.callId, isInternalDispatch(event));
        bucket.args.set(event.callId, { name: event.name, json: "" });
        update(bucket, event.callId, event.name, (part) => ({
          ...part,
          state: "input-streaming",
          inputText: "",
        }));
        return true;

      case "tool-call-delta": {
        const buffered = bucket.args.get(event.callId);
        if (buffered === undefined) return false;
        buffered.json += event.delta;
        update(bucket, event.callId, buffered.name, (part) => ({
          ...part,
          inputText: buffered.json,
        }));
        return true;
      }

      case "tool-call-end": {
        const buffered = bucket.args.get(event.callId);
        if (buffered === undefined) return false;
        bucket.args.delete(event.callId);
        applyInput(bucket, event.callId, buffered.name, parseArguments(buffered.json));
        return true;
      }

      case "tool-call": {
        const buffered = bucket.args.get(event.callId);
        bucket.args.delete(event.callId);
        const input =
          Object.keys(event.input).length === 0 && buffered !== undefined && buffered.json !== ""
            ? parseArguments(buffered.json)
            : event.input;
        markInternal(bucket, event.callId, isInternalDispatch(event));
        applyInput(bucket, event.callId, event.name, input);
        return true;
      }

      case "tool-confirmation-required":
        update(bucket, event.callId, event.name, (part) =>
          TERMINAL_STATES.has(part.state) ? part : { ...part, state: "awaiting-approval" },
        );
        return true;

      case "tool-dispatch-start":
        markInternal(bucket, event.callId, isInternalDispatch(event));
        update(bucket, event.callId, event.name, (part) => ({
          ...part,
          state: TERMINAL_STATES.has(part.state) ? part.state : "running",
          via: event.via,
        }));
        return true;

      case "tool-dispatch-end":
        markInternal(bucket, event.callId, isInternalDispatch(event));
        bucket.outcomes.add(event.callId);
        update(bucket, event.callId, event.name, (part) =>
          withPresentation(event.presentation)({
            ...part,
            state: event.outcome,
            durationMs: event.durationMs,
          }),
        );
        return true;

      case "tool-dispatch": {
        markInternal(bucket, event.callId, isInternalDispatch(event));
        const failed = !event.succeeded || event.isError === true;
        const keepOutcome = bucket.outcomes.has(event.callId);
        update(bucket, event.callId, event.name, (part) =>
          withPresentation(event.presentation)({
            ...part,
            state: keepOutcome ? part.state : failed ? "failed" : "succeeded",
            result: toResult(event.content, failed),
            durationMs: event.durationMs,
            metadata: event.metadata ?? part.metadata,
          }),
        );
        return true;
      }

      default:
        return false;
    }
  };

  /** The canonical message fills a tick only if that tick streamed nothing. */
  const adoptCanonical = (tick: number, content: readonly ContentBlock[]): boolean => {
    const slots = slotsFor(tick);
    if (slots.size > 0) return false;
    content.forEach((block, index) => {
      if (block.type === "tool_use") {
        anchorCall(tick, block.toolUseId);
        applyInput(root, block.toolUseId, block.name, block.input);
        markInternal(root, block.toolUseId, isInternalBlock(block));
        return;
      }
      slots.set(`c${index}`, { kind: "block", block });
    });
    return true;
  };

  const foldBlocks = (event: StreamEvent): boolean => {
    switch (event.type) {
      case "content-start":
        return bufferFor(event.tick, event.blockIndex, event.blockType) !== undefined;

      case "content-delta": {
        const buffer = bufferFor(event.tick, event.blockIndex, "text");
        if (buffer === undefined) return false;
        buffer.text += event.delta;
        return true;
      }

      case "content":
        if (event.content.type === "tool_use") {
          anchorCall(event.tick, event.content.toolUseId);
          applyInput(root, event.content.toolUseId, event.content.name, event.content.input);
          markInternal(root, event.content.toolUseId, isInternalBlock(event.content));
          return true;
        }
        slotsFor(event.tick).set(`b${event.blockIndex}`, { kind: "block", block: event.content });
        return true;

      case "reasoning-start":
        return bufferFor(event.tick, event.blockIndex, "reasoning") !== undefined;

      case "reasoning-delta": {
        const buffer = bufferFor(event.tick, event.blockIndex, "reasoning");
        if (buffer === undefined) return false;
        buffer.text += event.delta;
        return true;
      }

      case "reasoning":
        slotsFor(event.tick).set(`b${event.blockIndex}`, {
          kind: "block",
          block: { type: "reasoning", text: event.reasoning },
        });
        return true;

      case "custom-block-start": {
        const key = `k${customCount++}`;
        openCustom.set(event.tag, key);
        slotsFor(event.tick).set(key, {
          kind: "custom",
          tag: event.tag,
          attrs: event.attrs,
          content: "",
          summarized: false,
        });
        return true;
      }

      case "custom-block-delta": {
        const key = openCustom.get(event.tag);
        const slot = key === undefined ? undefined : slotsFor(event.tick).get(key);
        if (slot?.kind !== "custom" || slot.summarized) return false;
        slot.content += event.delta;
        return true;
      }

      case "custom-block": {
        const key = openCustom.get(event.tag) ?? `k${customCount++}`;
        openCustom.delete(event.tag);
        slotsFor(event.tick).set(key, {
          kind: "custom",
          tag: event.tag,
          attrs: event.attrs,
          content: event.content,
          summarized: true,
        });
        return true;
      }

      case "tool-call-start":
      case "tool-call":
        anchorCall(event.tick, event.callId);
        return true;

      case "message":
        return adoptCanonical(event.tick, event.message.content);

      default:
        return false;
    }
  };

  /** Stamps the spawned child's session onto the call whose handler spawned it. */
  const foldSpawn = (event: StreamEvent, bucket: Bucket): boolean => {
    if (event.type !== "spawn-start" || event.originCallId === undefined) return false;
    const origin = bucket.calls.get(event.originCallId);
    if (origin === undefined) return false;
    bucket.calls.set(event.originCallId, { ...origin, spawnSessionId: event.spawnSessionId });
    return true;
  };

  const upsertTick = (index: number, patch: Partial<TurnTick>): void => {
    ticks.set(index, { ...(ticks.get(index) ?? { index, settled: false }), ...patch });
  };

  /** `tick-end` and `tick` describe the same tick; merged, never counted twice. */
  const foldTicks = (event: StreamEvent): boolean => {
    switch (event.type) {
      case "tick-start":
        upsertTick(event.tickIndex, { settled: false });
        return true;
      case "tick-end":
        upsertTick(event.tickIndex, {
          settled: true,
          ...omitUndefined({
            stopReason: event.stopReason,
            usage: event.usage,
            cost: event.cost,
            model: event.model,
          }),
        });
        return true;
      case "tick":
        upsertTick(event.tickIndex, {
          settled: true,
          stopReason: event.stopReason,
          usage: event.usage,
          durationMs: event.durationMs,
          ...omitUndefined({ cost: event.cost, model: event.model }),
        });
        return true;
      default:
        return false;
    }
  };

  const foldChildren = (event: StreamEvent): boolean => {
    switch (event.type) {
      case "spawn-start":
        children.set(event.spawnSessionId, {
          sessionId: event.spawnSessionId,
          executionId: event.spawnExecutionId,
          ...omitUndefined({ originCallId: event.originCallId }),
          settled: false,
        });
        return true;
      case "spawn-end": {
        const child = children.get(event.spawnSessionId);
        if (child === undefined) return false;
        children.set(event.spawnSessionId, { ...child, settled: true, isError: event.isError });
        return true;
      }
      default:
        return false;
    }
  };

  const foldLifecycle = (event: StreamEvent): boolean => {
    if (event.type !== "execution-end" || settled) return false;
    settled = true;
    end = {
      outcome:
        event.error !== undefined
          ? "failed"
          : event.aborted === true
            ? "aborted"
            : event.stopReason === "vetoed"
              ? "vetoed"
              : "succeeded",
      stopReason: event.stopReason,
      cause:
        event.error === undefined
          ? undefined
          : { message: event.error.message, tag: event.error.name, status: undefined },
    };
    flushAllArgs();
    return true;
  };

  const isFresh = (event: StreamEvent): boolean => {
    if (!("sequence" in event)) return true;
    const highest = highestSequence.get(event.sessionId) ?? 0;
    if (event.sequence <= highest) return false;
    highestSequence.set(event.sessionId, event.sequence);
    return true;
  };

  const applyProgress = (event: Extract<StreamEvent, { type: "progress" }>): boolean => {
    const next = foldProgress(progress, event);
    if (next === progress) return false;
    progress = next;
    if (event.sessionId !== undefined && event.sessionId !== options.sessionId) {
      const tokens = reportedBy.get(event.sessionId) ?? new Set();
      tokens.add(event.token);
      reportedBy.set(event.sessionId, tokens);
    }
    return true;
  };

  const apply = (event: StreamEvent): boolean => {
    if (event.type === "progress") return changed(applyProgress(event));
    if (!isFresh(event)) return false;
    const bucket = event.sessionId === options.sessionId ? root : bucketFor(event.sessionId);
    if (executionId === undefined && bucket === root) executionId = event.executionId;
    const isRoot = bucket === root;
    const results = [
      foldCalls(event, bucket),
      foldSpawn(event, bucket),
      isRoot && foldBlocks(event),
      isRoot && foldLifecycle(event),
      isRoot && foldTicks(event),
      isRoot && foldChildren(event),
    ];
    return changed(results.some(Boolean));
  };

  const changed = (value: boolean): boolean => {
    if (value) cached = undefined;
    return value;
  };

  const decorate = (part: ToolCallPart): ToolCallPart => {
    const reported = progress.get(part.callId);
    const withProgress = reported === undefined ? part : { ...part, progress: reported };
    if (withProgress.spawnSessionId === undefined) return withProgress;
    const child = spawns.get(withProgress.spawnSessionId);
    if (child === undefined || child.calls.size === 0) return withProgress;
    return { ...withProgress, children: visibleCalls(child).map(decorate) };
  };

  const childWithProgress = (child: SpawnedChild): SpawnedChild => {
    const tokens = reportedBy.get(child.sessionId);
    if (tokens === undefined) return child;
    const states = [...tokens].flatMap((token) => {
      const state = progress.get(token);
      return state === undefined ? [] : [state];
    });
    return states.length === 0 ? child : { ...child, progress: states };
  };

  const materialize = (slot: Slot): ChatPart | undefined => {
    switch (slot.kind) {
      case "buffer":
        if (slot.text === "") return undefined;
        if (slot.type === "text") return { type: "text", text: slot.text };
        if (slot.type === "reasoning") return { type: "reasoning", text: slot.text };
        return { type: "block", block: { type: slot.type, text: slot.text } as ContentBlock };
      case "block":
        return blockToPart(slot.block);
      case "custom":
        return { type: "custom", tag: slot.tag, content: slot.content, attrs: slot.attrs };
      case "call": {
        if (root.internal.has(slot.callId)) return undefined;
        const part = root.calls.get(slot.callId);
        return part === undefined ? undefined : decorate(part);
      }
    }
  };

  const build = (): RunSnapshot => {
    const tickParts = new Map<number, readonly ChatPart[]>();
    for (const [tick, slots] of [...ticksContent].sort(([a], [b]) => a - b)) {
      const parts = [...slots.values()].flatMap((slot) => materialize(slot) ?? []);
      if (parts.length > 0) tickParts.set(tick, parts);
    }
    return {
      executionId,
      order: options.order,
      tickParts,
      toolCalls: visibleCalls(root).map(decorate),
      ticks: [...ticks.values()],
      children: [...children.values()].map(childWithProgress),
      settled,
      detached,
      end,
    };
  };

  return {
    get executionId() {
      return executionId;
    },
    get settled() {
      return settled;
    },
    apply,
    settle(terminal, died) {
      if (settled) return false;
      settled = true;
      detached = died;
      end = terminal;
      flushAllArgs();
      cached = undefined;
      return true;
    },
    snapshot: () => (cached ??= build()),
  };
}

const visibleCalls = (bucket: Bucket): ToolCallPart[] =>
  [...bucket.calls.values()].filter((part) => !bucket.internal.has(part.callId));
