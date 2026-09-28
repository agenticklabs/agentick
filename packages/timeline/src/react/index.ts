/**
 * `@agentick/timeline/react` — React bindings for TimelineHarness.
 *
 * The React surface for a harness lives in its own /react
 * subpath. Adopters using `@agentick/compiler-react` import the
 * hooks and components from here.
 */

// Side-effect import — registers the HookBridges.timeline slot.
import "../augment.js";

export { useTimeline } from "./use-timeline.js";
export { useHistory } from "./use-history.js";
export { Timeline, type TimelineProps, type TimelineRenderFn } from "./timeline.js";
export { Compaction, type CompactionProps } from "./compaction.js";
