import type {
  ChatMessage,
  ChatPart,
  ChatSegment,
  ExecutionGraph,
  SegmentKind,
  ToolCallPart,
} from "./types.js";
import { TERMINAL_STATES } from "./tool-call-part.js";

/** Reasoning reads as `internal`, a tool call as `action`, everything else as `response`. */
export function defaultSegmentKind(part: ChatPart): SegmentKind {
  if (part.type === "reasoning") return "internal";
  if (part.type === "tool-call") return "action";
  return "response";
}

/** Runs of adjacent same-kind parts, in order. */
export function segments(
  message: ChatMessage,
  classify: (part: ChatPart) => SegmentKind = defaultSegmentKind,
): readonly ChatSegment[] {
  const open: { kind: SegmentKind; parts: ChatPart[] }[] = [];
  for (const part of message.parts) {
    const kind = classify(part);
    const last = open.at(-1);
    if (last !== undefined && last.kind === kind) last.parts.push(part);
    else open.push({ kind, parts: [part] });
  }
  return open.map((segment, index) => ({ key: `${message.key}:${index}`, ...segment }));
}

const isRunning = (call: ToolCallPart): boolean => !TERMINAL_STATES.has(call.state);

/** What an assistant run is doing, how far in, at what (display) price. */
export function executionGraph(message: ChatMessage): ExecutionGraph | undefined {
  const { run } = message;
  if (run === undefined) return undefined;
  const settled = run.end !== undefined;
  const running = run.toolCalls.filter(isRunning);
  const open = [...run.ticks].reverse().find((tick) => !tick.settled);
  return {
    executionId: message.executionId,
    phase: settled ? "settled" : running.length > 0 ? "calling" : "generating",
    ticks: run.ticks,
    currentTick: open ?? run.ticks.at(-1),
    toolCalls: run.toolCalls,
    running,
    children: run.children,
    cost: run.cost,
    settled,
  };
}
