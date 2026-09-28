/**
 * `@agentick/timeline/react` — React bindings for TimelineHarness.
 *
 * Per ADR 27, the React surface for a harness lives in its own /react
 * subpath. Adopters using `@agentick/compiler-react` import the
 * hooks and components from here.
 *
 * @see docs/proposals/v2/blueprint/27-modular-built-ins.md
 */

// Side-effect import — registers the HookBridges.timeline slot.
import "../augment.js";

export { useTimeline } from "./use-timeline.js";
export { useHistory } from "./use-history.js";
export { Timeline, type TimelineProps, type TimelineRenderFn } from "./timeline.js";
export { Compaction, type CompactionProps } from "./compaction.js";
