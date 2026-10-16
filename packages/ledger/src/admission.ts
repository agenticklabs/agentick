import type { StreamName } from "./contract.js";
import type { Budget } from "./engine.js";

export type Refusal = "laneDepth" | "inFlightBytes";

/**
 * Admission control (DESIGN.md concern 8) and the per-stream lane (concern 7): what the
 * engine refuses rather than queues, and the order appends to one stream run in. Both are
 * decided synchronously, before anything is sent.
 */
export interface Admission {
  /** Why an append of `bytes` to `stream` would be refused now. */
  refuses(stream: StreamName, bytes: number): Refusal | undefined;
  /** Take the lane slot and the bytes, run `operation` after the stream's earlier appends, release on settle. */
  enter<T>(stream: StreamName, bytes: number, operation: () => Promise<T>): Promise<T>;
  levels(): { inFlightBytes: number; lanes: number; deepestLane: number };
}

interface Lane {
  tail: Promise<unknown>;
  depth: number;
}

export function admission(budget: Budget): Admission {
  const lanes = new Map<StreamName, Lane>();
  let inFlightBytes = 0;

  return {
    refuses(stream, bytes) {
      if ((lanes.get(stream)?.depth ?? 0) >= budget.laneDepth) return "laneDepth";
      if (inFlightBytes + bytes > budget.inFlightBytes) return "inFlightBytes";
      return undefined;
    },

    enter(stream, bytes, operation) {
      const lane = lanes.get(stream) ?? { tail: Promise.resolve(), depth: 0 };
      lane.depth++;
      inFlightBytes += bytes;
      const running = lane.tail.then(operation);
      const release = () => {
        lane.depth--;
        inFlightBytes -= bytes;
        if (lane.depth === 0) lanes.delete(stream);
      };
      lane.tail = running.then(release, release);
      lanes.set(stream, lane);
      return running;
    },

    levels: () => ({
      inFlightBytes,
      lanes: lanes.size,
      deepestLane: Math.max(0, ...[...lanes.values()].map((lane) => lane.depth)),
    }),
  };
}
