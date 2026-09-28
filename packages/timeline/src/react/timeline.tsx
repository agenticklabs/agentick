/**
 * `<Timeline>` — places the conversation at this position, the React face of
 * `timeline()`. Both run `placeTimeline` (filters, `window`, token budget), so
 * they place the same entries.
 *
 * @see ../timeline-node.ts
 */

import React, { useEffect, useMemo, useRef, type ReactNode } from "react";
import type { JSX } from "react";
import type { MessageTimelineEntry } from "@agentick/spec";
import { Message, Project } from "@agentick/compiler-react";

import { placeTimeline, type TimelinePlacementOptions } from "../placement.js";
import type { PlacedConversation } from "../timeline-node.js";
import { useTimeline } from "./use-timeline.js";

const h = React.createElement;

export type TimelineRenderFn = (placed: PlacedConversation) => ReactNode;

export interface TimelineProps extends TimelinePlacementOptions {
  /** Fired after render when entries are dropped to fit `maxTokens`. */
  readonly onEvict?: (entries: readonly MessageTimelineEntry[]) => void;
  /** A render function receiving `{ entries, budget, seqs }`, or JSX placed after the default messages. */
  readonly children?: TimelineRenderFn | ReactNode;
}

/**
 * @example
 * ```tsx
 * <Timeline roles={["user", "assistant"]} window={20} />
 *
 * <Timeline maxTokens={8000}>
 *   {({ entries, budget }) => entries.map((entry) => <Message key={entry.message.id} {...entry.message} />)}
 * </Timeline>
 * ```
 */
export function Timeline(props: TimelineProps): JSX.Element {
  const snapshot = useTimeline();
  const { kept, evicted, budget, seqs } = useMemo(
    () => placeTimeline(snapshot, props),
    [
      snapshot,
      props.roles,
      props.filter,
      props.window,
      props.maxTokens,
      props.strategy,
      props.headroom,
      props.preserveRoles,
      props.guidance,
    ],
  );

  const onEvictRef = useRef(props.onEvict);
  onEvictRef.current = props.onEvict;
  useEffect(() => {
    if (evicted.length > 0) onEvictRef.current?.(evicted);
  }, [evicted]);

  if (typeof props.children === "function") {
    return h(
      Project,
      { projectionKey: "timeline" },
      (props.children as TimelineRenderFn)({
        entries: kept,
        budget,
        seqs,
      }),
    );
  }

  return h(
    Project,
    { projectionKey: "timeline" },
    ...kept.map((entry, i) =>
      h(Message, { key: entry.message.id ?? `entry-${i}`, ...entry.message }),
    ),
    props.children ?? null,
  );
}
