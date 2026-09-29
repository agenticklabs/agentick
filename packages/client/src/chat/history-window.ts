import type { ChatMessage } from "./types.js";

/** Which committed history the store shows: everything from `floor` down, plus a page in flight. */
export interface HistoryWindow {
  /** Key of the oldest shown message; `null` shows every message; `undefined` until the first page lands, counting from the end. */
  readonly floor: string | null | undefined;
  /** Messages the page in flight reveals above `floor`. */
  readonly more: number;
}

export interface Revealed {
  /** Index of the first shown message. */
  readonly start: number;
  /** Messages the page in flight still lacks; 0 once it is satisfied or the log's start is held. */
  readonly needed: number;
}

export function reveal(
  messages: readonly ChatMessage[],
  window: HistoryWindow,
  logHead: boolean,
): Revealed {
  const whole = firstWholeIndex(messages, logHead);
  const floor =
    window.floor === undefined
      ? messages.length
      : window.floor === null
        ? 0
        : Math.max(
            0,
            messages.findIndex((message) => message.key === window.floor),
          );
  return {
    start: Math.max(whole, floor - window.more),
    needed: logHead ? 0 : Math.max(0, window.more - (floor - whole)),
  };
}

/**
 * 1 when the first message is a run the window holds from a later tick: its earlier ticks
 * sit on an unread page and would merge into it, so it stays hidden until they arrive.
 */
export function firstWholeIndex(messages: readonly ChatMessage[], logHead: boolean): number {
  const first = messages[0];
  if (logHead || first?.run === undefined || first.executionId === undefined) return 0;
  return first.run.ticks[0]?.index === 1 ? 0 : 1;
}
