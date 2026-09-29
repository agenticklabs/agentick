import type { ProgressStreamEvent, StreamEvent, StreamEventBase } from "@agentick/spec";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** An event without the context the session stamps on it; typed off the real union. */
export type EventBody = DistributiveOmit<StreamEvent, keyof StreamEventBase> & {
  readonly tick?: number;
  readonly sessionId?: string;
  readonly executionId?: string;
  readonly spawnPath?: readonly string[];
};

export const ROOT_SESSION = "session-1";
export const ROOT_EXECUTION = "exec-1";

let sequence = 0;

/** Stamp a body with plausible session context and the next sequence number. */
export function ev(body: EventBody): StreamEvent {
  sequence += 1;
  return {
    id: `evt-${sequence}`,
    sequence,
    tick: 1,
    timestamp: new Date(0).toISOString(),
    sessionId: ROOT_SESSION,
    executionId: ROOT_EXECUTION,
    ...body,
  } as StreamEvent;
}

/** A frame no `StreamEvent` member describes: what a newer server may send. */
export const foreign = (frame: object): StreamEvent => frame as StreamEvent;

/** A progress signal as `events()` yields it; it carries no `StreamEventBase`. */
export const progress = (frame: Omit<ProgressStreamEvent, "type">): StreamEvent => ({
  type: "progress",
  ...frame,
});

/** Events a spawned child emits on its own handle, as a consumer merges them in. */
export const childEvents = (spawnSessionId: string, bodies: readonly EventBody[]): StreamEvent[] =>
  bodies.map((body) =>
    ev({
      ...body,
      sessionId: spawnSessionId,
      spawnPath: [ROOT_SESSION],
      executionId: `exec-${spawnSessionId}`,
    }),
  );

/** A streamed text block: the start/delta/end run a provider emits. */
export const text = (value: string, blockIndex = 0, tick = 1): StreamEvent[] => [
  ev({ type: "content-start", blockIndex, blockType: "text", tick }),
  ev({ type: "content-delta", blockIndex, delta: value, tick }),
  ev({ type: "content-end", blockIndex, tick }),
];

export const USAGE = { inputTokens: 1, outputTokens: 1, totalTokens: 2 } as const;
