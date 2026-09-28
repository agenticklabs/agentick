/**
 * TimelineHarness — append-only log + materialized projection.
 *
 * Implements {@link TimelineHarnessProtocol}. Extends `BaseHarness<"timeline">`
 * so writes participate in the substrate's Operation contract.
 *
 * **Two-tier storage:**
 *
 *   - `persisted` — the durable, append-only log. Only `append` mutates
 *     it; once an entry lands, the harness will never remove or modify
 *     it. The session's source of truth for "what happened."
 *   - `projection` — what `read()`/`subscribe()` expose. Normally a
 *     live mirror of `persisted`; after `compact` or `replaceProjection`,
 *     can diverge. Subsequent appends land at the tail of the projection
 *     too — the natural "compacted prefix + recent" shape.
 *
 * **Invocation (ADR 51)** — every verb is a DECLARED COMMAND
 * (constructor, `this.command()`): `timeline:append`, `timeline:replaceProjection`,
 * `timeline:resetProjection`, `timeline:compact` (the **signal form**), and
 * `timeline:history` (the cursored READ — ADR 93's client scroll-back door). One
 * canonical string per verb is simultaneously the inbox message type over
 * `timeline:{scopeId}`, the op-name root, the authz scope label, and the
 * (matrix-gated) wire method name.
 *
 * `compact` crosses boundaries as a bare verb + optional advisory
 * `instructions` (serializable data) resolved against the
 * construction-bound default strategy (`TimelineHarnessOptions.compact`
 * / `withTimeline({ compact })`). The strategy itself — executable
 * configuration — never travels; the explicit-arg `compact(strategy)`
 * form is an in-process-only override and stays a hand-built Operation
 * by doctrine (ADR 51 §1.2).
 *
 * @see docs/proposals/v2/blueprint/26-harness-api-shape.md
 * @see docs/proposals/v2/blueprint/51-invocation-and-authorization.md
 */

import { mergeLayered, omitUndefined } from "@agentick/utils";

import { Effect } from "effect";
import {
  BaseHarness,
  getContext,
  runHarnessProtocol,
  generateId,
  type BaseHarnessOptions,
  type Unsubscribe,
} from "@agentick/runtime";
import { LogView, type LogProjectionMeta } from "@agentick/store";
import { coldStart, lastReplyAt } from "./cold-start.js";

import { MemoryTimelineStore, timelineScopeKey } from "./store.js";
import { hydrateFromStore } from "./hydrators.js";
import type {
  TimelineCompactCtx,
  TimelineCompactor,
  TimelineDefinition,
  TimelineHydrateCtx,
  TimelineHydrator,
} from "./definition.js";
import type {
  AgentContext,
  AgentContextContributor,
  BranchCapable,
  BranchCtx,
  CheckpointCapable,
  DropCapable,
  DropCtx,
  TimelineHarnessFx,
  SubstrateError,
  CompactResult,
  CompactDecisionCtx,
  CompactStrategy,
  ContentBlock,
  CostRollup,
  EventBus,
  JournalingPolicy,
  MessageEnvelope,
  MessageHandlerError,
  MessageInbox,
  ModelUsage,
  Operation,
  OperationJournal,
  OperationOrigin,
  SeqTagged,
  StopCause,
  StandardSchemaV1,
  ExecutionCursor,
  TimelineAppendInput,
  TimelineEntry,
  TimelineHarnessProtocol,
  TimelineStore,
  TimelineReplaceProjectionInput,
  TimelineSnapshot,
  MessageTimelineEntry,
  PlacementSource,
  ProtocolEvent,
  TurnBoundaryEntry,
  UsageStats,
} from "@agentick/spec";
import {
  CompactHandlerFailed,
  CompactStrategyMissing,
  DEFAULT_JOURNALING_POLICY,
  HandlerError,
  TIMELINE_APPEND_EVENT_NAME,
  TIMELINE_COMPACT_EVENT_NAME,
  TimelineHydrateFailed,
  TimelineWriteFailed,
} from "@agentick/spec";

import type { TimelineHistoryInput, TimelineHistoryPage } from "./wire-augment.js";

// ADR 80/83 — light up the compaction verb. `timeline:compact` is a DECLARED
// command (`compactCmd`, the signal form) routed through `runOperation`, so
// typing it here mints `onBeforeTimelineCompact` / `onAfterTimelineCompact` on
// the derived `CommandHooks` surface. Input is the wire-safe compact SIGNAL
// (the `compactCmd` generic — the resident strategy never travels); output the
// `CompactResult`. The in-process-only explicit-arg `compact(strategy)` form
// shares the op name, so its hooks fire too; the signal input is the widest
// type both carry on the registry key.
declare module "@agentick/runtime" {
  interface CommandRegistry {
    "timeline:append": { input: TimelineAppendInput; output: void };
    "timeline:replaceProjection": { input: TimelineReplaceProjectionInput; output: void };
    "timeline:resetProjection": { input: undefined; output: void };
    "timeline:compact": {
      input: { readonly instructions?: string | readonly unknown[] };
      output: CompactResult;
    };
    "timeline:history": { input: TimelineHistoryInput; output: TimelineHistoryPage };
  }
}

/**
 * Journaling for the timeline surface: the substrate default, plus the READ
 * class.
 *
 * `timeline:history` is a READ — it changes nothing, so there is nothing to
 * recover or audit-replay from a durable record of it. Journaling reads would
 * grow the recovery spine without ever being read back, and a client paging
 * scroll-back does it a page at a time. So the read is **bus-only**: still
 * observable live (metrics, tracing, an audit subscriber that wants to see who
 * read what), never durable. Writes (`append` / `compact` /
 * `replaceProjection`) keep the default `requested` + `terminal` journaling.
 *
 * An adopter-supplied `policy` layers ON TOP (per-key), so this is a default and
 * not a mandate.
 */
const TIMELINE_JOURNALING: Readonly<Record<string, "always" | "bus-only" | "drop">> = {
  "timeline:command:history": "bus-only",
};

// TODO(D-phase): a read's terminal envelope carries its RESULT, so a large
// scroll-back page is published to the session bus (journaling is already off).
// It is scope-confined — only that session's subscribers see it — but it is pure
// noise. The fix is a per-op result projection at the terminal (publish a size
// summary for reads), which belongs in the operation runner, not here.
//
// `buildSessionBridges` (@agentick/session) threads the session's OWNING
// principal into every bridge harness, so `this.principal` — and therefore
// `storeCtx().principal` (store-write attribution) and what
// `deriveOperationCtx`/`makeEvent` stamp — is the session's identity here.
// Verified by @agentick/session's bridge-principal-attribution.spec.ts.

/** A declared command's public invoker (ADR 51). */
type Cmd<I, R> = (input: I, opts?: { readonly origin?: OperationOrigin }) => Promise<R>;

/**
 * Construction options for {@link TimelineHarness} — the {@link
 * TimelineDefinition} (ADR 93: *the definition IS the options*) plus the
 * substrate slots every harness takes ({@link BaseHarnessOptions}: inherited
 * interceptors, telemetry, metadata).
 *
 * There is exactly ONE adopter-facing shape. `defineTimeline({...})`,
 * `withTimeline({...})`, `createApp({ timeline })`, and this constructor all
 * consume the same definition; the only thing the constructor adds is what the
 * runtime — never the adopter — supplies.
 */
export interface TimelineHarnessOptions
  extends BaseHarnessOptions<unknown, "timeline">, TimelineDefinition {}

/**
 * Payload schema for the `timeline:compact` **signal form** (ADR 51):
 * a bare verb with optional advisory `instructions`. The resident
 * default strategy is authoritative to honor or ignore them; the
 * strategy itself never travels.
 */
const compactSignalSchema: StandardSchemaV1<{
  readonly instructions?: string | readonly unknown[];
}> = {
  "~standard": {
    version: 1,
    vendor: "@agentick/timeline",
    validate: (value) => {
      if (value === undefined || value === null) return { value: {} };
      if (typeof value !== "object") {
        return { issues: [{ message: "compact signal payload must be an object" }] };
      }
      const instructions = (value as { instructions?: unknown }).instructions;
      if (
        instructions !== undefined &&
        typeof instructions !== "string" &&
        !Array.isArray(instructions)
      ) {
        return {
          issues: [{ message: "instructions must be a string or an array of content blocks" }],
        };
      }
      return { value: value as { instructions?: string | readonly unknown[] } };
    },
  },
};

/**
 * Payload schema for `timeline:history` — the cursored page request.
 *
 * NORMALIZING as well as validating: it returns ONLY the seq window (`fromSeq` /
 * `toSeq` / `limit`), so the addressing key the dynamic wire lane passes through
 * (`sessionId`) and any other extra never reach the body. The harness reads its
 * OWN scopeId; a caller-supplied session id must not be able to steer the read
 * (the address already selected the session, and the target rule already gated
 * it).
 */
const historyRequestSchema: StandardSchemaV1<TimelineHistoryInput> = {
  "~standard": {
    version: 1,
    vendor: "@agentick/timeline",
    validate: (value) => {
      if (value === undefined || value === null) return { value: {} };
      if (typeof value !== "object") {
        return { issues: [{ message: "history payload must be an object" }] };
      }
      const { fromSeq, toSeq, limit } = value as {
        fromSeq?: unknown;
        toSeq?: unknown;
        limit?: unknown;
      };
      const issues: Array<{ message: string }> = [];
      const bound = (name: string, v: unknown): void => {
        if (v !== undefined && !(Number.isSafeInteger(v) && (v as number) >= 0)) {
          issues.push({ message: `${name} must be a non-negative integer` });
        }
      };
      bound("fromSeq", fromSeq);
      bound("toSeq", toSeq);
      bound("limit", limit);
      if (issues.length > 0) return { issues };
      return {
        value: omitUndefined({
          fromSeq: fromSeq as number | undefined,
          toSeq: toSeq as number | undefined,
          limit: limit as number | undefined,
        }),
      };
    },
  },
};

export class TimelineHarness
  extends BaseHarness<"timeline">
  implements
    TimelineHarnessProtocol,
    CheckpointCapable,
    BranchCapable,
    DropCapable,
    PlacementSource,
    AgentContextContributor
{
  // ─── Storage (the LOG-archetype projection: two tiers + versions +
  // snapshot cache + render pings + the write-behind pump — ADR 49) ───
  //
  // The whole two-tier / write-behind / compaction-target machine lives in
  // `LogView<TimelineEntry>` (`@agentick/store`); this harness holds only
  // its DOMAIN logic (turn boundaries, compaction STRATEGIES, the declared
  // commands) and delegates every storage touch to `log`.
  private readonly log: LogView<TimelineEntry>;
  /** `read()`'s snapshot with the log-derived facts, identity-stable per projection version. */
  private derived: { version: number; snapshot: TimelineSnapshot } | undefined;

  // ─── Durable backing (ADR 49) ───
  /** Append-only durable store for the persisted tier; keyed by scopeId (= sessionId). */
  private readonly store: TimelineStore;

  // ─── Bounded log indexes (§2.7) — the sync reads that used to force a full
  // in-memory mirror of the log, replaced by structures maintained at the
  // append choke + rebuilt at seed. Independent of compaction: the projection
  // may fold; these track the LOG. ───
  /** Input entries since the last assistant entry — `trailingInput()`. */
  private tailInput: MessageTimelineEntry[] = [];
  /** Total input entries appended — `inputEntryCount()` (the tick-loop read). */
  private inputCount = 0;
  /** Per-execution coordinates — `executionCursor()`, O(1). */
  private readonly cursors = new Map<
    string,
    { lastTickIndex: number; boundary?: ExecutionCursor["boundary"] }
  >();

  private rebuildLogIndexes(entries: readonly TimelineEntry[]): void {
    this.tailInput = [];
    this.inputCount = 0;
    this.cursors.clear();
    for (const e of entries) this.foldLogIndexes(e);
  }

  /** Fold ONE appended/seeded entry into the bounded indexes. */
  private foldLogIndexes(e: TimelineEntry): void {
    if (e.kind === "boundary") {
      const c = this.cursors.get(e.boundary.executionId);
      if (c === undefined) {
        this.cursors.set(e.boundary.executionId, {
          lastTickIndex: 0,
          boundary: e.boundary.outcome,
        });
      } else {
        c.boundary = e.boundary.outcome; // last-boundary-wins
      }
      return;
    }
    if (e.kind !== "message") return;
    if (e.message.role === "assistant") {
      this.tailInput = [];
    } else if (TimelineHarness.isInputEntry(e)) {
      this.tailInput.push(e);
      this.inputCount += 1;
    }
    const meta = e.message.metadata;
    if (meta?.executionId !== undefined) {
      const c = this.cursors.get(meta.executionId);
      const tick = meta.tickIndex ?? 0;
      if (c === undefined) {
        this.cursors.set(meta.executionId, { lastTickIndex: tick });
      } else if (tick > c.lastTickIndex) {
        c.lastTickIndex = tick;
      }
    }
  }

  /** Emit turn-boundary records (ADR 53). Default true. */
  private readonly turnBoundaries: boolean;
  private readonly writePolicy: "behind" | "through";
  /**
   * Construction-bound default compaction (ADR 51 signal form), in whichever
   * arm of the dichotomy the definition supplied: a configured
   * {@link CompactStrategy} value, or the `(entries, ctx)` function sugar. At
   * most one is set; {@link defaultStrategy} collapses them to the one shape the
   * body consumes.
   */
  private readonly compactStrategy?: CompactStrategy;
  private readonly generate: import("@agentick/spec").CompactGenerate | undefined;
  private readonly compactor?: TimelineCompactor;
  /**
   * The genesis seam (ADR 93) — resolved at construction from the definition's
   * `hydrate` slot, defaulting to {@link hydrateFromStore} whenever a `store`
   * was configured (ADR 49 open-or-rehydrate, preserved exactly). `undefined`
   * means "no genesis": a store-less harness starts empty, which is what the
   * bundled in-memory default has always done.
   */
  private readonly hydrator?: TimelineHydrator;

  // ─── Declared commands (ADR 51) — assigned in the constructor ───
  private readonly appendCmd: Cmd<TimelineAppendInput, void>;
  private readonly replaceProjectionCmd: Cmd<TimelineReplaceProjectionInput, void>;
  private readonly resetProjectionCmd: Cmd<undefined, void>;
  private readonly compactCmd: Cmd<
    { readonly instructions?: string | readonly unknown[] },
    CompactResult
  >;
  private readonly historyCmd: Cmd<TimelineHistoryInput, TimelineHistoryPage>;

  get id(): string {
    return this.scopeId;
  }

  readonly placement = {
    key: "timeline",
    unplaced: () => {
      const count = this.read().entries.filter(
        (entry) => entry.kind === "message" && entry.visibility !== "log",
      ).length;
      if (count === 0) return undefined;
      return {
        message: `${count} conversation entries, but nothing places the timeline, so the model sees none of them.`,
        count,
      };
    },
  };

  agentContext(): Pick<AgentContext, "history"> {
    const read = () => this.read().entries;
    return {
      history: {
        get records() {
          return read();
        },
      },
    };
  }

  constructor(
    scopeId: string,
    journal: OperationJournal,
    bus: EventBus,
    inbox: MessageInbox,
    options: TimelineHarnessOptions = {},
  ) {
    super("timeline", scopeId, journal, bus, inbox, {
      ...options,
      // The read class (bus-only history) is a DEFAULT: an adopter `policy`
      // layers over it per-key rather than being replaced by it.
      policy: mergeLayered<JournalingPolicy>(
        DEFAULT_JOURNALING_POLICY,
        { override: TIMELINE_JOURNALING },
        options.policy,
      ),
    });
    this.store = options.store ?? new MemoryTimelineStore();
    this.turnBoundaries = options?.turnBoundaries ?? true;
    this.writePolicy = options.writePolicy ?? "behind";
    this.generate = options.generate;
    // The `compact` slot takes either form of the ADR-42 dichotomy: a
    // `(entries, ctx)` function (declarative shorthand) or a configured
    // `CompactStrategy` value (`fromHandler(...)`, an adopter factory).
    this.compactStrategy = typeof options.compact === "function" ? undefined : options.compact;
    this.compactor = typeof options.compact === "function" ? options.compact : undefined;
    // Genesis (ADR 93): the definition's hydrator, defaulting to the full
    // store read whenever durability is configured. Resolved — not RUN — here:
    // definitions are inert until install and genesis runs at session-open.
    this.hydrator =
      (options.hydrate as TimelineHydrator | undefined) ??
      (options.store !== undefined ? hydrateFromStore() : undefined);
    // The two-tier / write-behind / compaction-target storage machine — keyed
    // by scopeId (= sessionId). The pump's raw store-write rejection is mapped
    // to the typed `TimelineWriteFailed` a session barrier catchTags (write-
    // through: `append` rejects; write-behind: `flush()` throws).
    this.log = new LogView<TimelineEntry>({
      store: this.store,
      logKey: this.scopeId,
      writePolicy: this.writePolicy,
      wrapWriteError: (cause) => new TimelineWriteFailed({ cause }),
    });
    // Drain buffered write-behind entries before the harness tears down —
    // ADR 49: session close() awaits the flush barrier.
    this.onClose(() => this.log.flush());

    // ─── Declared commands (ADR 51) — the single declaration site per
    // verb. Inbox message types, canonical op naming, enumeration, and
    // (future, matrix-gated) wire methods all derive from these; the
    // pre-registry `handleMessage` switch is gone. Payload shapes are
    // unchanged (zero wire-shape change). Payloads carried no
    // validation before the registry; schemas stay off for parity —
    // EXCEPT the new compact signal form, a new surface that validates.
    // NO scope factory. `parentScope` (declared at construction, gap-filled by
    // `makeEvent`) carries the owning session; a command that adds no dims of its
    // own declares nothing.
    this.appendCmd = this.command({
      name: "timeline:append",
      handler: (i: TimelineAppendInput) => this.appendBody(i),
    });
    this.replaceProjectionCmd = this.command({
      name: "timeline:replaceProjection",
      handler: (i: TimelineReplaceProjectionInput) => this.replaceProjectionBody(i),
    });
    this.resetProjectionCmd = this.command({
      name: "timeline:resetProjection",
      handler: () => this.resetProjectionBody(),
    });
    // The ADR 51 signal form: a bare `timeline:compact` verb — from the
    // inbox, another node, or (matrix-gated) the wire — runs the
    // construction-bound default strategy. Optional advisory
    // `instructions` ride as data; the resident strategy is
    // authoritative to honor or ignore them. The strategy itself never
    // travels (the explicit-arg `compact(strategy)` stays an
    // in-process-only hand-built operation by doctrine).
    this.compactCmd = this.command({
      name: "timeline:compact",
      // VERB-MATRIX ratified wire row (#140/#141) — grantable, deny-by-default.
      exposure: "wire",
      input: compactSignalSchema,
      handler: (signal) =>
        Effect.gen(this, function* () {
          const base = this.defaultStrategy();
          if (base === undefined) {
            return yield* Effect.fail(new CompactStrategyMissing());
          }
          const effective: CompactStrategy =
            signal.instructions !== undefined
              ? { ...base, instructions: signal.instructions as CompactStrategy["instructions"] }
              : base;
          return yield* this.compactBody(effective);
        }),
    });
    // The client READ door (ADR 93 §"The client read doors"): a standard read is
    // a wire-exposable command, not a bespoke gateway method. Payload is two
    // scalars, result is a seq-cursored page — fully serializable, so the verb is
    // addressable from the inbox, another node, or (grant-gated) a wire client.
    // Deny-by-default is the existing mechanism, unchanged: the dynamic lane
    // treats a non-`wire` verb as an absent method, an exposed verb still needs a
    // grant on `timeline:history`, and the same-principal target rule scopes it
    // to the addressed session's owner.
    this.historyCmd = this.command({
      name: "timeline:history",
      exposure: "wire",
      input: historyRequestSchema,
      description: "Read a cursored page of the durable timeline log",
      handler: (input) =>
        Effect.tryPromise({
          try: () => this.historyPage(input),
          // The store-lacks-`history` failure is a configuration fact, not a
          // defect: surface it as a clean operation failure so the caller (and
          // the wire edge) sees the message rather than a fiber death.
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
    });
  }

  /**
   * Collapse the `compact` slot's two dichotomy arms to the ONE shape the body
   * consumes: a resident {@link CompactStrategy}. Returns `undefined` when no
   * default was configured — the no-arg signal form then fails with
   * `CompactStrategyMissing`, which is the contract.
   */
  /**
   * Whether the resident strategy wants to fold at this size (ADR 97).
   *
   * The strategy stays private — the caller asks a question and gets a verdict,
   * which is what keeps the threshold in exactly one place. A harness with no
   * strategy bound says no: an absent opinion is not a yes.
   */
  shouldCompact(ctx: CompactDecisionCtx): boolean {
    return this.defaultStrategy()?.shouldCompact?.(ctx) ?? false;
  }

  /**
   * The tree's strategy, when one is rendered (ADR 97). Outranks the
   * construction-bound default for as long as it is mounted.
   */
  private declaredStrategy?: CompactStrategy;

  declareCompact(strategy: CompactStrategy): Unsubscribe {
    this.declaredStrategy = strategy;
    return () => {
      // Identity-checked so a late unmount cannot clear a strategy some other
      // component has since declared — the same rule `ToolBridge` follows.
      if (this.declaredStrategy === strategy) this.declaredStrategy = undefined;
    };
  }

  private defaultStrategy(): CompactStrategy | undefined {
    // Tree over config — inner scope wins, as everywhere else.
    if (this.declaredStrategy !== undefined) return this.declaredStrategy;
    if (this.compactStrategy !== undefined) return this.compactStrategy;
    const fn = this.compactor;
    if (fn === undefined) return undefined;
    // Adapt the `(entries, ctx)` sugar to the resident `CompactStrategy` shape.
    // `source: "persisted"` matches `fromHandler`'s default — the fold input is
    // the durable log. The ctx is derived PER CALL so the compactor sees the
    // invoking op's identity + diagnostics, and the signal form's advisory
    // `instructions` ride on it.
    // A DESTRUCTURE, not a second construction. `compactBody` mints the ctx and
    // both forms receive the same one, so a facet added later cannot land on the
    // sugar and miss the configured form.
    return {
      source: "persisted",
      run: async ({ entries, ...ctx }) => fn(entries, ctx),
    };
  }

  /**
   * Derive the ctx handed to the `compact(entries, ctx)` definition sugar — the
   * op's identity + facets, with the ADR-51 signal form's advisory
   * `instructions` composed in as a boundary extra (branded in one mint, ADR 91
   * §Phase-2, so the lazy facet getters survive).
   */
  private compactCtx(instructions?: string | readonly ContentBlock[]): TimelineCompactCtx {
    return this.deriveOperationCtx(
      // NOT AN EVENT SCOPE — the STORE KEY, and the key IS the
      // composed `scopeId` (`LogView({ logKey: this.scopeId })`). Same field name,
      // different concept; see the note on `hydrateCtx`.
      { sessionId: this.scopeId, op: "TimelineCompact" },
      omitUndefined({ instructions }),
    ) as TimelineCompactCtx;
  }

  /**
   * Derive the ctx handed to the definition's genesis hydrator (ADR 91/93).
   *
   * Minted through `deriveOperationCtx` — the branded boundary constructor — so
   * the hydrator sees the session's identity (`sessionId`, `principal`) and
   * diagnostics (`log`/`trace`/`metrics`/`run`) rather than nothing, plus two
   * boundary facets composed INTO the same branded mint: the definition's
   * `store` (the typed `ctx.store` facet) and the journal's READ slice
   * (`journalReader`), which is what makes an event-sourced hydrator — a fold
   * over the journal — writable with no framework change.
   *
   * The result is also a valid {@link StoreCtx}, so `hydrateFromStore` hands
   * `ctx` straight to `store.read(key, ctx)` with no repacking.
   */
  private hydrateCtx(): TimelineHydrateCtx {
    return this.deriveOperationCtx(
      // NOT AN EVENT SCOPE. `hydrateFromStore` reads this as the LOG KEY —
      // `store.read(ctx.sessionId ?? "", ctx)` — and the log key is the composed
      // `scopeId` the `LogView` was built with, so the composed value is correct
      // here and only here. `StoreCtx` calling its key `sessionId` is why a sweep
      // that deleted `sessionId: this.scopeId` on sight silently emptied genesis.
      //
      // TODO(store-ctx-key-name): `StoreCtx.sessionId` should be `logKey` (or
      // `scopeKey`). One field name carrying two concepts — "which session emitted
      // this" and "which row do I read" — is the same collision this sweep exists
      // to remove, one layer down.
      // NOT AN EVENT SCOPE — the STORE KEY (see the note above).
      { sessionId: this.scopeId },
      {
        store: this.store,
        journalReader: this.journal,
        ...(this.principal !== undefined ? { principal: this.principal } : {}),
      },
    ) as TimelineHydrateCtx;
  }

  /**
   * Durable-backing store label — observability / conformance.
   * `"memory"` for the bundled default.
   */
  get backend(): string {
    return this.store.backend;
  }

  // ─────────── Sync surface — projection (the primary consumer view) ───────────

  read(): TimelineSnapshot {
    const snapshot = this.log.snapshot();
    if (this.derived?.version !== snapshot.version) {
      const byTtl = new Map<number, number | undefined>();
      this.derived = {
        version: snapshot.version,
        snapshot: {
          ...snapshot,
          lastReplyAt: lastReplyAt(snapshot.entries),
          coldStart: (ttlMs) => {
            if (!byTtl.has(ttlMs)) byTtl.set(ttlMs, coldStart(snapshot.entries, ttlMs));
            return byTtl.get(ttlMs);
          },
        },
      };
    }
    return this.derived.snapshot;
  }

  subscribe(listener: () => void): Unsubscribe {
    return this.log.subscribe(listener);
  }

  // ─────────── Sync surface — pending (queued, awaiting drain) ───────────

  // ─────────── Sync surface — log (tooling / custom compactors) ───────────

  /**
   * Cursored, seq-tagged read of the durable log (#187) — the in-process face of
   * the `timeline:history` command. Runs the SAME body a wire client reaches, so
   * the read's hooks and guards fire on both paths; it just hands back the rows
   * and drops the paging cursor (an in-process caller holds the last `seq`).
   *
   * @throws {Error} the configured store implements no cursored read — use
   *   the store's `read` for the seq-less full read.
   */
  async history(options?: TimelineHistoryInput): Promise<ReadonlyArray<SeqTagged<TimelineEntry>>> {
    const page = await this.historyCmd(options ?? {});
    return page.entries;
  }

  /**
   * The history command body: flush, page, and derive the next cursor.
   *
   * Flushes the write-behind buffer FIRST so a page reflects every completed
   * append (a client that just sent a message and immediately scrolls back must
   * not read a log missing it), then delegates to the store's optional `history`.
   *
   * The cursor follows the read's DIRECTION, which the port's anchor rule fixes:
   * a request carrying `fromSeq` paged forward, so it gets `nextFromSeq`
   * (`lastSeq + 1`); one without paged backward from the tail (or from `toSeq`),
   * so it gets `nextToSeq` (`firstSeq - 1`). Either is present IFF the page
   * FILLED its `limit` — a full page MAY have more that way, a short or uncapped
   * one ran out of log. Both are BOUNDS in a sparse `seq` space, never a claim
   * that an entry sits at them, and `nextToSeq` is omitted at seq 0 (nothing can
   * sit below it).
   */
  private async historyPage(input: TimelineHistoryInput): Promise<TimelineHistoryPage> {
    await this.flush();
    if (this.store.history === undefined) {
      // Loud, not degraded: `fromSeq` is a store-assigned cursor, so answering
      // from a positional `read()` slice would return the WRONG window the
      // moment a prune breaks the correspondence (the `defineTimelineStore.query`
      // precedent).
      throw new Error(
        `TimelineStore "${this.store.backend}" does not implement the optional ` +
          "cursored read (history). Implement it (see runTimelineStoreConformance) " +
          "or read the full log through the store (`history` is the cursored door).",
      );
    }
    const entries = await this.store.history(this.scopeId, input, this.storeCtx());
    const capped = input.limit !== undefined && entries.length >= input.limit && input.limit > 0;
    if (!capped || entries.length === 0) return { entries };
    if (input.fromSeq !== undefined) {
      return { entries, nextFromSeq: entries[entries.length - 1]!.seq + 1 };
    }
    const firstSeq = entries[0]!.seq;
    return firstSeq > 0 ? { entries, nextToSeq: firstSeq - 1 } : { entries };
  }

  /**
   * {@link ExecutionCursor} over the persisted tier — the resume seam
   * (execution-resume.md §3.4). Derived HERE so no consumer scans entries to
   * compute coordinates; the last matching boundary wins (a re-driven turn's
   * boundary supersedes provenance an earlier crash left behind).
   */
  executionCursor(executionId: string): ExecutionCursor | undefined {
    const c = this.cursors.get(executionId);
    if (c === undefined) return undefined;
    return {
      lastTickIndex: c.lastTickIndex,
      ...(c.boundary !== undefined ? { boundary: c.boundary } : {}),
    };
  }

  lastCompaction(): LogProjectionMeta | undefined {
    return this.log.lastCompaction();
  }

  /**
   * Install entries into both tiers WITHOUT writing them back to the store —
   * the genesis seed law ({@link hydrate} runs it for a configured hydrator).
   * Public so a test rig or an adopter driving genesis itself can open a
   * harness on a known conversation.
   */
  seed(entries: readonly TimelineEntry[] | readonly SeqTagged<TimelineEntry>[]): void {
    this.log.seed(entries);
    this.rebuildLogIndexes(this.log.read());
  }

  // ─────────── Async surface — full Operations ───────────

  /**
   * The Effect-canonical composable surface (ADR 77).
   *
   * `BaseHarness` hands every harness a working `.fx` carrying `use`, so this
   * harness typechecked and resolved with NO operation twins at all — and every
   * append therefore went through the Promise facade below, whose
   * `runHarnessProtocol` is a `runPromise` ROOT that severs the fiber. Since
   * `RuntimeContext` is ambient ON the fiber, the tick scope was gone by the
   * time the append's Operation was built: no timeline envelope was
   * attributable to the tick that caused it. A caller already in a fiber must
   * compose `fx.append` instead.
   */
  get fx(): TimelineHarnessFx {
    return {
      ...super.fx,
      append: (entries) => this.appendFx(entries),
    };
  }

  /**
   * The un-run append — the twin `fx.append` exposes and the Promise facade
   * runs. Zero entries is a no-op that emits NO envelope (the facade's
   * contract), so the check lives here where both paths cross it.
   */
  private appendFx(
    entries: readonly TimelineEntry[],
  ): Effect.Effect<void, TimelineWriteFailed | SubstrateError, never> {
    if (entries.length === 0) return Effect.void;
    return this.commandEffect<TimelineAppendInput, void, TimelineWriteFailed>("timeline:append", {
      entries,
    });
  }

  append(...entries: TimelineEntry[]): Promise<void> {
    return runHarnessProtocol(this.appendFx(entries));
  }

  /**
   * The append command body (runs inside the `timeline:append`
   * operation — declared in the constructor, ADR 51).
   */
  private appendBody(input: TimelineAppendInput): Effect.Effect<void, TimelineWriteFailed, never> {
    // `LogView.append` updates memory synchronously (both tiers), then persists
    // per the write policy: write-through awaits the store and REJECTS with the
    // wrapped `TimelineWriteFailed` on failure; write-behind buffers + kicks the
    // pump and resolves immediately (durability at the `flush()` barrier). A
    // store-write failure is OPERATIONAL, not a defect — the wrapped
    // `TimelineWriteFailed` lands in the error channel so the session barrier
    // can `catchTag` it (same treatment compact() gives its own failure).
    for (const e of input.entries) this.foldLogIndexes(e);
    return Effect.tryPromise({
      try: () => this.log.append(input.entries, this.storeCtx()),
      catch: (cause) =>
        cause instanceof TimelineWriteFailed ? cause : new TimelineWriteFailed({ cause }),
    });
  }

  /**
   * Await the write-behind pump — every appended entry is durable in the
   * store on resolution (ADR 49 flush barrier). The loop executor awaits
   * this at execution end, and `session.close()` awaits it via `onClose`.
   * A no-op in `"through"` mode (nothing is ever buffered). Rejects if a
   * buffered store write failed.
   *
   * Invariant: any process that subsequently `read`s the store sees every
   * completed execution.
   */
  flush(): Promise<void> {
    // The write-behind barrier lives in `LogView`; it throws the wrapped
    // `TimelineWriteFailed` (same error the write-through path fails with) if a
    // buffered write failed, LEFT LATCHED — the harness has diverged from its
    // store and cannot silently "recover." The session's execution-end barrier
    // catchTags this and lands the session on "failed" status (A2.2 — see
    // @agentick/session sendBody).
    return this.log.flush();
  }

  /**
   * {@link CheckpointCapable} — the flush barrier IS the checkpoint. The
   * timeline's durable state is its store, so persisting is draining the
   * write-behind pump into it; nothing is serialized and no value crosses the
   * seam. A rejection aborts the caller's operation (the session never unmounts
   * behind a failed flush).
   *
   * @see docs/proposals/v2/checkpointing.md §3.2
   */
  persist(): Promise<void> {
    return this.flush();
  }

  /**
   * {@link BranchCapable} — the fork transport (checkpointing §5). The
   * framework's whole part: stamp the params and call the store. How a log
   * inherits — copy a bounded prefix, record an edge and stitch on read — is
   * the store's ({@link TimelineStore.branch}); no row passes through here.
   * This is what retires the ADR-93 fork law: a child branches, then genesises
   * over what its store made durable.
   */
  async branch(ctx: BranchCtx): Promise<void> {
    if (this.store === undefined) return;
    await this.store.branch(
      this.scopeId,
      { logKey: timelineScopeKey(ctx.from.sessionId), seq: ctx.from.seq },
      ctx.storeCtx,
    );
  }

  /**
   * {@link DropCapable} — end this log's durable life (checkpointing §6). The
   * destroy transport: without it a destroyed session's conversation survives in
   * the app-scoped default store and a later session reusing the id hydrates it
   * back. Idempotent — deleting an absent log resolves.
   */
  async dropScope(ctx: DropCtx): Promise<void> {
    await this.store.delete(this.scopeId, ctx.storeCtx);
  }

  /**
   * GENESIS (ADR 93) — run the definition's `hydrate(ctx)` and SEED the
   * harness with what it returns. The resume path (ADR 49 §Hydration), now
   * behind an adopter seam instead of a hardcoded full store read.
   *
   * Also the {@link CheckpointCapable} hydrate: opening on what is durable and
   * resuming on it are the same operation, so there is one store-read path, not
   * two. REPLACE semantics — both tiers become what the hydrator returned
   * (`log.seed`), so a projection that had diverged by compaction rebuilds from
   * the resumed log. The session's `HydrateCtx` is ignored: the store key is
   * this harness's own composed `scopeId`, not the raw session id (see
   * `hydrateCtx`).
   *
   * Called at session-open — after identity stamping, before first render and
   * before any append (the session chains this ahead of the compiler mount) —
   * and again on each `session.restore()`. A no-op when the definition
   * configures neither a `store` nor a `hydrate`.
   *
   * **The seed law.** The returned entries are SEEDED into both tiers — they are
   * NEVER appended, so nothing is written back to the store. A hydrator reads
   * what is already durable (or deliberately synthesizes ephemera); re-appending
   * would duplicate the log on every resume.
   *
   * **Fork/spawn.** Genesis must not run for a child that inherits its parent's
   * image. That decision belongs to the session (it knows its lineage), which
   * simply does not call this — see the session's `genesisReady`.
   *
   * @throws {TimelineError._tag === "TimelineHydrateFailed"} the hydrator threw;
   *   session creation fails rather than half-genesising the session.
   */
  async hydrate(): Promise<void> {
    const hydrate = this.hydrator;
    if (hydrate === undefined) return;
    let entries: readonly TimelineEntry[] | readonly SeqTagged<TimelineEntry>[];
    try {
      entries = await hydrate(this.hydrateCtx());
    } catch (cause) {
      throw cause instanceof TimelineHydrateFailed ? cause : new TimelineHydrateFailed({ cause });
    }
    this.seed(entries);
  }

  // TODO(A2.2): on store-write failure the current pump batch is dropped and
  // the rejection surfaces via `flush()` (now inside `LogView.runPump`). ADR 49
  // wants this to transition the session to an errored status + retry per
  // adapter policy — that belongs in the session/loop-executor barrier.

  compact(strategy?: CompactStrategy): Promise<CompactResult> {
    if (strategy === undefined) {
      // Signal form (ADR 51): the declared `timeline:compact` command —
      // same path a bare verb takes over the inbox. Runs the
      // construction-bound default; rejects with CompactStrategyMissing
      // when none is configured.
      return this.compactCmd({});
    }
    // Explicit-arg form: an in-process-only override (inner-scope-wins).
    // Stays a hand-built Operation BY DOCTRINE — the input carries a
    // function (the strategy), so it can never be a declared command
    // (ADR 51 §1.2: executable configuration is unaddressable).
    const op: Operation<CompactStrategy, CompactResult, CompactHandlerFailed> = {
      opId: `timeline:compact:${generateId()}`,
      surface: "timeline",
      name: TIMELINE_COMPACT_EVENT_NAME,
      scope: {},
      input: strategy,
    };
    return runHarnessProtocol(this.runOperation(op, (s) => this.compactBody(s)));
  }

  /**
   * The compaction body — shared by the explicit-arg operation above
   * and the declared signal-form command (constructor). `source`
   * selects the fold INPUT (full log vs current projection); the
   * mutation target is always the projection (`log.replaceProjection`)
   * — the durable log is never rewritten.
   */
  private compactBody(
    s: CompactStrategy,
  ): Effect.Effect<CompactResult, CompactHandlerFailed, never> {
    const source: "persisted" | "projection" = s.source ?? "persisted";
    return Effect.gen(this, function* () {
      // The compaction runs inside `runOperation`, so the token IS the owning
      // operation's id — no second correlation id to reconcile. The fallback
      // covers a direct body call outside a command scope.
      const ctx = yield* getContext;
      const token = ctx.opId ?? generateId();
      // ONE store read serves both the persisted-source fold input and the
      // known-set below — the log's only home is the store (§2.7). Flush
      // first: write-behind may lag appends the projection already shows.
      const logEntries = yield* Effect.tryPromise({
        try: async () => {
          await this.log.flush();
          return this.store.read(this.scopeId, this.storeCtx());
        },
        catch: (cause) => new CompactHandlerFailed({ cause }),
      });
      const sourceEntries = source === "persisted" ? logEntries : this.log.read();
      const before = sourceEntries.length;
      // The opening frame, from the HARNESS rather than the strategy: a
      // strategy's own first report typically waits on its model's first token,
      // which leaves the seconds in between with a fold running and no frame
      // saying so. No `total` — a subscriber that draws bars renders
      // indeterminate until the strategy publishes a measured one.
      yield* Effect.ignore(
        this.emitProgress(
          {},
          { token, op: TIMELINE_COMPACT_EVENT_NAME, progress: 0 },
          omitUndefined({ parentOpId: ctx.opId }),
        ),
      );
      // A compaction strategy's `run` is typically a model call (the
      // contract says so) — its failure is OPERATIONAL (timeout,
      // rate-limit), not a programming defect. Surface it as the typed,
      // catchable CompactHandlerFailed in the error channel, NOT an
      // orDie defect: an adopter (ernesto's LLM compactor) can catchTag
      // it and retry / skip compaction / error the session.
      const next = yield* Effect.tryPromise({
        try: () =>
          s.run({
            ...this.compactCtx(s.instructions),
            entries: sourceEntries,
            ...omitUndefined({ generate: this.generate }),
            progress: (u) =>
              Effect.runFork(
                this.emitProgress(
                  {},
                  { token, op: TIMELINE_COMPACT_EVENT_NAME, ...u },
                  omitUndefined({ parentOpId: ctx.opId }),
                ),
              ),
          }),
        catch: (cause) => new CompactHandlerFailed({ cause }),
      });
      const entries = [...next];
      // A compaction PRODUCES facts — a summary is one. Appending them keeps
      // the log append-only (this is not a rewrite) and stops the strategy's
      // output being a projection artifact that evaporates on restart, which is
      // what forced every adopter to build a side table for it.
      const known = new Set(logEntries.map(entryKey));
      const produced = entries.filter((e) => !known.has(entryKey(e)));
      yield* Effect.tryPromise({
        try: () =>
          this.log.commitCompaction(produced, entries, this.storeCtx(), {
            at: Date.now(),
            source,
            entriesBefore: before,
            entriesAfter: entries.length,
            ...omitUndefined({ strategyMetadata: s.metadata }),
          }),
        catch: (cause) => new CompactHandlerFailed({ cause }),
      });
      for (const e of produced) this.foldLogIndexes(e);
      yield* this.publishProduced(produced, ctx.opId);
      const result: CompactResult = {
        entriesBefore: before,
        entriesAfter: entries.length,
        source,
      };
      return result;
    });
  }

  /**
   * A compaction's produced facts reach live client windows through the SAME
   * envelope shape an append publishes — `timelineEventQuery()` (name
   * `timeline:command:append`, phase `requested`, payload `{ entries }`) is the
   * only thing `timelineView` folds, so a summary that skips it exists only for
   * clients that reload. Bus-only by construction: `commitCompaction` already
   * made the entries durable, and a journaled `requested` with no operation
   * behind it would read as an append that never ran. A bus failure is ignored
   * for the same reason a forked progress emit's is — the commit has already
   * succeeded, and the entries reach every client on its next hydration.
   */
  private publishProduced(
    entries: readonly TimelineEntry[],
    parentOpId?: string,
  ): Effect.Effect<void, never, never> {
    if (entries.length === 0) return Effect.void;
    const key = {
      surface: this.surface,
      name: TIMELINE_APPEND_EVENT_NAME,
      phase: "requested" as const,
    };
    if (!this.bus.hasSubscriberFor(key)) return Effect.void;
    const payload: TimelineAppendInput = { entries };
    const envelope = {
      id: generateId(),
      surface: this.surface,
      name: TIMELINE_APPEND_EVENT_NAME,
      phase: "requested",
      timestamp: Date.now(),
      ...(parentOpId !== undefined ? { parentOpId } : {}),
      scope: omitUndefined({
        ...this.parentScope,
        ...(this.principal !== undefined ? { principal: this.principal } : {}),
      }),
      payload,
    } as ProtocolEvent;
    return Effect.ignore(this.bus.append(envelope));
  }

  replaceProjection(input: TimelineReplaceProjectionInput): Promise<void> {
    return this.replaceProjectionCmd(input);
  }

  /** The replaceProjection command body (declared in the constructor). */
  private replaceProjectionBody(
    i: TimelineReplaceProjectionInput,
  ): Effect.Effect<void, never, never> {
    return Effect.sync(() => {
      const entries = [...i.entries];
      this.log.replaceProjection(entries, {
        at: Date.now(),
        source: "projection",
        entriesBefore: this.log.read().length,
        entriesAfter: entries.length,
      });
    });
  }

  resetProjection(): Promise<void> {
    return this.resetProjectionCmd(undefined);
  }

  /** The resetProjection command body (declared in the constructor). */
  private resetProjectionBody(): Effect.Effect<void, never, never> {
    // A store-read failure here is a defect, not a typed channel: the command
    // registry types this verb's error channel `never`, and a projection reset
    // that cannot read the log has no meaningful partial outcome.
    return Effect.promise(() => this.log.resetProjection(this.storeCtx())).pipe(Effect.asVoid);
  }

  // ─────────── Turn boundaries (ADR 53, simplified) ───────────
  //
  // Consumption is NON-DESTRUCTIVE — the loop re-renders the whole log
  // every tick — so nothing here is load-bearing. The boundary entry is
  // an emitted RECORD (segmentation + turn-aggregate usage); the
  // trailing-input fold is a derived convenience.

  /** Input predicate (ADR 53 §2.5) — a named constant, not config. */
  private static isInputEntry(e: TimelineEntry): e is MessageTimelineEntry {
    return e.kind === "message" && e.message.role === "user";
  }

  /**
   * Input entries after the LAST assistant entry — the trailing-input fold (ADR 53 §2.3b). UI styling and resume prompts read
   * this; NOTHING load-bearing does. Multi-tick turns append one
   * assistant entry per generation; "after the last" still detects
   * the trailing set correctly.
   */
  trailingInput(): readonly MessageTimelineEntry[] {
    return [...this.tailInput];
  }

  /** Count of input entries appended to the log — the session's live
   *  continuation check compares this across ticks. A maintained counter
   *  (§2.7): the log has no in-memory mirror to scan. */
  inputEntryCount(): number {
    return this.inputCount;
  }

  /**
   * Emit the turn-boundary RECORD (ADR 53 §2.3b) — segmentation, outcome, the turn's
   * aggregate usage (which may exceed the entry-sum when a tick billed tokens but
   * appended nothing), and the target that ran it.
   *
   * Read by NOTHING in the framework for behavior — it is a record, not a control signal
   * — and disableable via `options.turnBoundaries: false`. It is written for readers: a
   * UI segmenting a conversation, an eval, and an application computing its own "entries
   * since the last comparable success" window when a turn starts failing.
   */
  endTurn(input: {
    readonly executionId: string;
    readonly outcome: "succeeded" | "failed" | "aborted" | "vetoed";
    readonly usage?: UsageStats;
    /**
     * The turn's PER-MODEL breakdown. The flat `usage` above is safe to sum
     * and meaningless to price — a turn changes model (a per-tick `<Model>`,
     * a steer, a `setModel`), so it routinely mixes rate tiers. This is the
     * shape cost is actually a function of.
     */
    readonly byModel?: Readonly<Record<string, ModelUsage>>;
    /**
     * What the turn cost, folded from per-tick costs stamped at act time.
     * `partial` when any tick was unpriced — an unpriced tick never folds in
     * as a zero, so the total is either complete or says how much of itself
     * is missing.
     */
    readonly cost?: CostRollup;
    readonly stopCause?: StopCause;
    readonly target?: { readonly provider?: string; readonly modelId?: string };
    /** Backlog F — the whole turn/execution was internal (client-hidden). */
    readonly internal?: boolean;
  }): Promise<void> {
    if (!this.turnBoundaries) return Promise.resolve();
    const entry: TurnBoundaryEntry = {
      kind: "boundary",
      boundary: {
        executionId: input.executionId,
        outcome: input.outcome,
        // The cause rides the record, not just the outcome: a turn that dies
        // before its first tick appends no assistant entry, so this boundary is
        // the only durable evidence the turn happened — and an outcome with no
        // cause tells a reloaded client that something ended badly, and no more.
        // `target` rides the record because a SUCCEEDED boundary is a proof of
        // projectability, and a proof is only about the target that gave it. An
        // application narrowing its suspects to "entries since the last success" needs to
        // know whether that success is comparable — a failover or a model swap makes it
        // not. This is the one part of that fold the application cannot derive itself.
        // This spread is an ALLOWLIST — a field absent from it is silently
        // dropped, which is how `byModel` / `cost` went missing at first.
        ...omitUndefined({
          usage: input.usage,
          byModel: input.byModel,
          cost: input.cost,
          stopCause: input.stopCause,
          target: input.target,
          // Backlog F — the execution's durable internal stamp (cost-query rung).
          internal: input.internal === true ? true : undefined,
        }),
      },
      ts: Date.now(),
      visibility: "log",
    };
    return this.append(entry);
  }

  // ─────────── Inbox routing ───────────

  /**
   * All timeline verbs are DECLARED COMMANDS (ADR 51) — the command
   * registry in `BaseHarness.dispatchMessage` routes
   * `timeline:append/queue/drain/replaceProjection/resetProjection/compact`
   * before this fallthrough is ever consulted. Only unknown types land
   * here.
   */
  protected handleMessage(
    msg: MessageEnvelope,
  ): Effect.Effect<unknown, MessageHandlerError, never> {
    return Effect.fail(new HandlerError({ cause: `Unknown timeline message type: ${msg.type}` }));
  }
}

/**
 * Identity for the compaction append-diff. A message entry is its `id`; any
 * other shape has no stable key, so it counts as newly produced — duplicating
 * an entry in the log is recoverable, silently dropping one is not.
 */
function entryKey(entry: TimelineEntry): string {
  return entry.kind === "message" ? `m:${entry.message.id}` : `#${JSON.stringify(entry)}`;
}
