import { messages } from "@agentick/compiler";
import type {
  AgentDeferred,
  AgentNodes,
  MessageTimelineEntry,
  TimelineEntry,
} from "@agentick/spec";
import { deferred, element } from "@agentick/spec";

import { placeTimeline, type TimelinePlacementOptions } from "./placement.js";
import type { TokenBudgetInfo } from "./token-budget.js";

export interface PlacedConversation {
  readonly entries: readonly MessageTimelineEntry[];
  readonly budget: TokenBudgetInfo | null;
  readonly seqs: ReadonlyMap<TimelineEntry, number>;
}

export interface TimelineOptions extends TimelinePlacementOptions {
  /** What goes at this position. Omitted, each kept entry becomes one message. */
  readonly render?: (placed: PlacedConversation) => AgentNodes;
}

// TODO(timeline-on-evict): a function root has no effect phase, so `onEvict` stays <Timeline>-only.
/** Places the conversation at this position: the only way it reaches the model. */
export function timeline(options: TimelineOptions = {}): AgentDeferred {
  return deferred("timeline", (ctx) => {
    const { kept, budget, seqs } = placeTimeline(ctx.bridges.timeline.read(), options);
    return element(
      "project",
      { projectionKey: "timeline" },
      options.render === undefined
        ? messages(kept)
        : options.render({
            entries: kept,
            budget,
            seqs,
          }),
    );
  });
}

/** `timeline()` as an agentick JSX component; `children` is the render callback. */
export function Timeline({
  children,
  ...options
}: Omit<TimelineOptions, "render"> & {
  readonly children?: TimelineOptions["render"];
}): AgentDeferred {
  return timeline(children === undefined ? options : { ...options, render: children });
}
