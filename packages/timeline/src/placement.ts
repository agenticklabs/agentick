import { omitUndefined } from "@agentick/utils";
import type { MessageTimelineEntry, TimelineEntry, TimelineSnapshot } from "@agentick/spec";

import { compactEntries, type CompactionStrategy, type TokenBudgetInfo } from "./token-budget.js";

/** What `timeline()` and `<Timeline>` keep of the conversation, applied in this order. */
export interface TimelinePlacementOptions {
  /** Restrict to these roles. */
  readonly roles?: readonly string[];
  /** Custom predicate applied after role filtering. */
  readonly filter?: (entry: MessageTimelineEntry) => boolean;
  /** Keep the newest N message entries. */
  readonly window?: number;
  /** Maximum tokens for kept entries. Enables compaction when set. */
  readonly maxTokens?: number;
  /** Compaction algorithm. Default: `"sliding-window"`. */
  readonly strategy?: CompactionStrategy;
  /** Reserve tokens for safety margin. Default: 0. */
  readonly headroom?: number;
  /** Roles never evicted by `sliding-window`. Default: `["system"]`. */
  readonly preserveRoles?: readonly string[];
  /** Forwarded to custom compaction functions. */
  readonly guidance?: string;
}

export interface PlacedTimeline {
  readonly kept: readonly MessageTimelineEntry[];
  readonly evicted: readonly MessageTimelineEntry[];
  readonly budget: TokenBudgetInfo | null;
  /** The store's seq per entry, by identity, where assigned. See `TimelineSnapshot.seqs`. */
  readonly seqs: ReadonlyMap<TimelineEntry, number>;
}

const NO_SEQS: ReadonlyMap<TimelineEntry, number> = new Map();

/**
 * The message entries a placement puts in the request. `visibility: "log"`
 * entries are never placed; `"observer"` entries are, and the formatter drops
 * them from model context.
 */
export function placeTimeline(
  snapshot: TimelineSnapshot,
  options: TimelinePlacementOptions = {},
): PlacedTimeline {
  const filtered = applyFilters(
    snapshot.entries.filter(
      (entry): entry is MessageTimelineEntry =>
        entry.kind === "message" && entry.visibility !== "log",
    ),
    options,
  );
  const seqs = snapshot.seqs ?? NO_SEQS;
  if (options.maxTokens === undefined) {
    return {
      kept: filtered,
      evicted: [],
      budget: null,
      seqs,
    };
  }
  const result = compactEntries(filtered, {
    maxTokens: options.maxTokens,
    ...omitUndefined({
      strategy: options.strategy,
      headroom: options.headroom,
      preserveRoles: options.preserveRoles,
      guidance: options.guidance,
    }),
  });
  return {
    kept: result.kept,
    evicted: result.evicted,
    budget: {
      maxTokens: options.maxTokens,
      effectiveBudget: options.maxTokens - (options.headroom ?? 0),
      currentTokens: result.currentTokens,
      evictedCount: result.evicted.length,
      isCompacted: result.evicted.length > 0,
    },
    seqs,
  };
}

function applyFilters(
  entries: readonly MessageTimelineEntry[],
  options: TimelinePlacementOptions,
): readonly MessageTimelineEntry[] {
  let out = entries;
  if (options.roles !== undefined && options.roles.length > 0) {
    const allowed = options.roles;
    out = out.filter((entry) => allowed.includes(entry.message.role));
  }
  if (options.filter !== undefined) out = out.filter(options.filter);
  if (options.window !== undefined && options.window > 0 && out.length > options.window) {
    out = out.slice(-options.window);
  }
  return out;
}
