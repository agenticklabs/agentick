import type {
  ClientElicitationHandle,
  ContentBlock,
  MessageTimelineEntry,
  SessionMessage,
  StopCause,
  StreamEvent,
  StreamEventBase,
  TimelineEntry,
  TurnBoundaryEntry,
} from "@agentick/spec";
import { vi } from "vitest";

import { createRunFold } from "../run-fold.js";
import type { RunSnapshot } from "../types.js";

let clock = 0;

export function entry(
  message: Partial<SessionMessage> & Pick<SessionMessage, "role" | "content">,
): MessageTimelineEntry {
  clock += 1;
  return { kind: "message", message: { id: `msg-${clock}`, ts: clock, ...message } };
}

export const toolUse = (
  callId: string,
  name: string,
  input: Record<string, unknown> = {},
): ContentBlock => ({ type: "tool_use", toolUseId: callId, name, input });

/** The `role: "tool"` entry the session appends per dispatch result. */
export const result = (
  callId: string,
  name: string,
  content: readonly ContentBlock[],
  isError?: boolean,
): MessageTimelineEntry =>
  entry({
    role: "tool",
    toolCallId: callId,
    name,
    content: [
      { type: "tool_result", toolUseId: callId, name, content, ...(isError ? { isError } : {}) },
    ],
  });

/** An assistant entry the loop committed for `(executionId, tickIndex)`. */
export const tickEntry = (
  executionId: string,
  tickIndex: number,
  content: readonly ContentBlock[],
): TimelineEntry => entry({ role: "assistant", content, metadata: { executionId, tickIndex } });

export const boundary = (
  executionId: string,
  outcome: TurnBoundaryEntry["boundary"]["outcome"],
  stopCause?: StopCause,
): TimelineEntry => {
  clock += 1;
  return {
    kind: "boundary",
    boundary: { executionId, outcome, ...(stopCause ? { stopCause } : {}) },
    ts: clock,
    visibility: "log",
  };
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type EventBody = DistributiveOmit<StreamEvent, keyof StreamEventBase> & {
  readonly tick?: number;
  readonly sessionId?: string;
  readonly executionId?: string;
  readonly spawnPath?: readonly string[];
};

let sequence = 0;

export function streamEvent(body: EventBody): StreamEvent {
  sequence += 1;
  return {
    id: `evt-${sequence}`,
    sequence,
    tick: 1,
    timestamp: new Date(0).toISOString(),
    sessionId: "session-1",
    executionId: "exec-1",
    ...body,
  } as StreamEvent;
}

/** A streamed text block at `tick`. */
export const streamedText = (value: string, tick = 1, blockIndex = 0): StreamEvent[] => [
  streamEvent({ type: "content-start", blockIndex, blockType: "text", tick }),
  streamEvent({ type: "content-delta", blockIndex, delta: value, tick }),
  streamEvent({ type: "content-end", blockIndex, tick }),
];

/** Events emitted by a spawned child session. */
export const childEvents = (spawnSessionId: string, bodies: readonly EventBody[]): StreamEvent[] =>
  bodies.map((body) =>
    streamEvent({ ...body, sessionId: spawnSessionId, spawnPath: ["session-1"] }),
  );

/** Fold `events` for `session-1` into the snapshot the store would hand `toChatMessages`. */
export function liveRun(events: readonly StreamEvent[], order = 1): RunSnapshot {
  const fold = createRunFold({ sessionId: "session-1", order });
  for (const event of events) fold.apply(event);
  return fold.snapshot();
}

/** A pending tool-confirmation ask for `toolUseId`, with spied replies. */
export function confirmationAsk(toolUseId: string, message = "Allow?"): ClientElicitationHandle {
  return {
    correlationId: `ask-${toolUseId}`,
    replyTo: "inbox",
    mode: "form",
    message,
    hints: { kind: "tool_confirmation" },
    metadata: { toolUseId, toolName: "delete_file", arguments: { path: "/tmp/x" } },
    receivedAt: 0,
    accept: vi.fn(async () => {}),
    decline: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
  };
}
