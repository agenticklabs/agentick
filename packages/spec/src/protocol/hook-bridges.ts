/**
 * Hook bridges — runtime-provided implementations that React hooks
 * inside a compiler harness call into.
 *
 * Hooks like `useTimeline`, `useKnob`, `useData`, `useLoopControl`
 * cannot reach across the spec firewall directly — the runtime never
 * hands a React component a live `Session` object. Instead, the
 * runtime constructs *bridges* (one implementation per protocol the
 * hook needs) and passes them in via `MountInput.bridges`. The
 * compiler harness wraps the React render in a context provider
 * carrying these bridges; hooks consume them via `useContext`.
 *
 * Pluggability: any object satisfying a bridge interface can be
 * supplied. Tests pass in-memory stubs; cluster impls pass remote
 * proxies; persistent runtimes pass durable accessors. The compiler
 * harness does not know or care.
 *
 * @see docs/proposals/v2/blueprint/21-reconciler-implementation.md §Hook bridges
 * @see docs/proposals/v2/blueprint/03-reconciler-harness.md §Hooks model
 */
import type { SessionFrom } from "./session-store.js";

import type { Unsubscribe } from "./inbox.js";
import type { ExecutorProtocol } from "./executor.js";
import type { StoreCtx } from "./store-ctx.js";
import type { LanguageModelExecutionResult } from "../data/execution-result.js";
import type { ExecutionTarget } from "../data/execution-target.js";

export type { Unsubscribe };

// ============================================================================
// Aggregate
// ============================================================================

/**
 * Bundle of bridges the runtime supplies to a compiler harness mount.
 *
 * **Per ADR 27 (modular built-ins):** this interface is intentionally a
 * minimal seed. Every harness package — built-in (timeline, knobs,
 * state, gates) and optional (sandbox, mcp, subscriptions) — registers
 * its slot via TypeScript module augmentation:
 *
 *   declare module "@agentick/spec" {
 *     interface HookBridges {
 *       readonly timeline: TimelineHarnessProtocol;
 *     }
 *   }
 *
 * Spec stays neutral about what's on the substrate. The harness package
 * imports its own `augment.ts` as a side effect, adding the slot to the
 * type. Adopters who import the harness package (transitively, via the
 * `agentick` metapackage or directly) see the slot typed correctly.
 *
 * The slots declared in this file are the small interface-only contracts
 * that don't have a dedicated harness package — `data`, `loop`,
 * `session`, `tools`. Anything backed by a real harness (timeline,
 * knobs, state, sandbox, ...) augments from its own package.
 *
 * @see docs/proposals/v2/blueprint/27-modular-built-ins.md
 */
export interface HookBridges {
  /**
   * Blocking async resolution (the `useData` backbone). Reference impl
   * `InMemoryDataBridge` lives in `@agentick/compiler`. The
   * interface stays in spec because it's the no-Suspense contract the
   * compiler render loop is built against.
   */
  readonly data: DataBridge;
  /** Imperative tick control. The reactor for `useLoopControl()`. */
  readonly loop: LoopBridge;
  /** Snapshot view of the current session identity. Read-only. */
  readonly session: SessionBridge;
  /**
   * Tool registration bridge — exposed when the session's tool
   * executor is wired. Each mounted tool (`mountTool`, wrapped by the
   * React `createTool`) registers its own handler here.
   */
  readonly tools?: ToolBridge;
  /**
   * Where `<Model>` registers the model its IR declaration names (ADR 56).
   * Reference impl `InMemoryModelBridge` in `@agentick/compiler`.
   */
  readonly models?: ModelBridge;
  // Foundational and optional harness slots (timeline, knobs, state,
  // sandbox, mcp, ...) are added by their respective packages via
  // `declare module "@agentick/spec"` augmentation. They do NOT live in
  // this interface body — see ADR 27.
}

// ============================================================================
// CheckpointCapable — the leaf hook for store-backed harnesses
// ============================================================================

/**
 * What a checkpoint hook receives: the store scope key, the epoch stamp a
 * store SHOULD record so a skewed resume is diagnosable, the store-call
 * context, and the deadline a shutdown flush honors. There is deliberately
 * no `reason` — a hook that can see its trigger flushes differently per
 * trigger, and the single-recovery-path guarantee dies at the leaves.
 *
 * @see docs/proposals/v2/checkpointing.md §3.2
 */
export interface PersistCtx {
  readonly sessionId: string;
  readonly tick: number;
  readonly storeCtx: StoreCtx;
  readonly signal?: AbortSignal;
}

/** The hydrate-side twin of {@link PersistCtx}. */
export interface HydrateCtx {
  readonly sessionId: string;
  readonly tick: number;
  readonly storeCtx: StoreCtx;
  readonly signal?: AbortSignal;
}

/**
 * A harness that owns its durable state in its OWN store. `persist` flushes
 * write-behind to that store; `hydrate` loads the latest for the session
 * scope. No value crosses the seam — the composition root sequences the
 * fan-out and never sees harness state.
 *
 * A rejected `persist` aborts the caller's operation (a failed flush must
 * never be followed by an unmount); a rejected `hydrate` fails the resume.
 *
 *
 * @see docs/proposals/v2/checkpointing.md §3.2
 */
export interface CheckpointCapable {
  persist(ctx: PersistCtx): Promise<void>;
  hydrate(ctx: HydrateCtx): Promise<void>;
}

/** Runtime feature-detection for {@link CheckpointCapable}. */
export function isCheckpointCapable(x: unknown): x is CheckpointCapable {
  return (
    x !== null &&
    typeof x === "object" &&
    typeof (x as { persist?: unknown }).persist === "function" &&
    typeof (x as { hydrate?: unknown }).hydrate === "function"
  );
}

/**
 * What a branch hook receives: the edge the session record carries, alongside
 * the usual checkpoint scope. `from.sessionId` is the source; `from.seq` is
 * ADR 100 law 1's INCLUSIVE upper bound on the source's sequence. Snapshot-
 * shaped scopes (knobs, state) ignore the bound: they are state-as-of, not
 * sequences. The harness derives both scopes by its own composition rule and
 * branches at the store layer — no data crosses the seam.
 */
export interface BranchCtx extends HydrateCtx {
  readonly from: SessionFrom;
}

/**
 * A store-backed harness that can branch its scope — the fork transport
 * (checkpointing §5). `branch` copies the source scope's records onto this
 * harness's own scope in its OWN store (composable from read + append; a
 * store MAY override with a native copy), then leaves the projection as a
 * subsequent `hydrate` would find it. A harness without durable state simply
 * does not implement it.
 *
 * @see docs/proposals/v2/checkpointing.md §5
 */
export interface BranchCapable {
  branch(ctx: BranchCtx): Promise<void>;
}

/** Runtime feature-detection for {@link BranchCapable}. */
export function isBranchCapable(x: unknown): x is BranchCapable {
  return (
    x !== null && typeof x === "object" && typeof (x as { branch?: unknown }).branch === "function"
  );
}

/** What a drop hook receives — the same scope ctx `hydrate` reads under. */
export type DropCtx = HydrateCtx;

/**
 * A store-backed harness that can DELETE its own scope — the destroy transport,
 * the third direction beside `persist`/`hydrate` and `branch`. Without it,
 * `app.destroySession` frees the session record and leaves every harness
 * partition behind forever, and a later session reusing the id hydrates a
 * conversation that was supposed to be gone.
 *
 * Irreversible, and deliberately narrow: a harness deletes its OWN scope in its
 * OWN store and nothing else. A harness with no durable state does not implement
 * it.
 *
 * @see docs/proposals/v2/checkpointing.md §6
 */
export interface DropCapable {
  dropScope(ctx: DropCtx): Promise<void>;
}

/** Runtime feature-detection for {@link DropCapable}. */
export function isDropCapable(x: unknown): x is DropCapable {
  return (
    x !== null &&
    typeof x === "object" &&
    typeof (x as { dropScope?: unknown }).dropScope === "function"
  );
}

// ============================================================================
// PlacementSource — content that reaches the model only where it is placed
// ============================================================================

/**
 * A bridge whose content reaches the model only where the root places it
 * under `placement.key`. `unplaced()` describes what would be lost when
 * nothing does, or is `undefined` when there is nothing to lose.
 *
 * @see docs/site/specs/render-rule.md §6.2
 */
export interface PlacementSource {
  readonly placement: {
    readonly key: string;
    unplaced(): { readonly message: string; readonly count: number } | undefined;
  };
}

export function isPlacementSource(bridge: unknown): bridge is PlacementSource {
  if (typeof bridge !== "object" || bridge === null) return false;
  const placement = (bridge as { placement?: unknown }).placement;
  return (
    typeof placement === "object" &&
    placement !== null &&
    typeof (placement as { key?: unknown }).key === "string" &&
    typeof (placement as { unplaced?: unknown }).unplaced === "function"
  );
}

// ============================================================================
// Data bridge — the no-Suspense contract
// ============================================================================

/**
 * Blocking async-data resolution for the compiler render loop.
 *
 * **Critical contract: this is NOT React Suspense.**
 *
 * The compiler does not use `<Suspense>` boundaries and does not
 * surface "loading" states in the rendered IR. Every `RenderedTree`
 * produced by the harness reflects a fully-resolved view of the
 * application.
 *
 * **Compiler-agnostic by design.** The protocol splits cache access
 * (`peek`) from fetch initiation (`fetch`) so each compiler can
 * compose them into its idiom:
 *
 *   - React: `useData` throws the pending Promise (Suspense-like).
 *   - Angular: convert to Observable via `from(promise)` or RxJS.
 *   - Signal-based: subscribe and re-evaluate the derived signal on
 *     cache change.
 *
 * Mechanics:
 *
 *   1. `peek(key)` returns the entry's current state — a tagged
 *      `DataEntry` (`value` / `pending` / `error`) — or `undefined`
 *      if no entry exists for `key`. Synchronous; allocates one
 *      tagged object per call.
 *   2. `fetch(key, fetcher)` initiates a fetch if no entry exists,
 *      joins the in-flight Promise if pending, or returns a resolved
 *      Promise of the cached value if already fulfilled. Always
 *      returns a Promise.
 *   3. `subscribe(key, listener)` notifies on any entry state change
 *      (value, pending, error). Used by compilers that need to
 *      re-render on cache mutation.
 *   4. When a fetcher rejects, the rejection is cached for that key.
 *      The next `peek(key)` returns `{ kind: "error", error }`. The
 *      next `fetch(key, …)` returns the rejected Promise of the
 *      cached error.
 *
 * Implementations:
 *   - In-memory: a `Map<key, Entry>` where Entry tracks
 *     pending Promise / fulfilled value / rejected error.
 *   - Durable: write-through to a persistent KV; the cache survives
 *     a resume — a TTL'd cache refetches instead.
 *
 * Implementations MUST be deterministic on repeated keys within one
 * mount session — same key → same fetcher → same cached value.
 */
export interface DataBridge {
  /**
   * Snapshot probe — returns the entry's current cache state for
   * `key`, or `undefined` when no entry exists. Synchronous. Allocates
   * one `DataEntry<T>` object per call (the tagged shape).
   */
  peek<T>(key: string): DataEntry<T> | undefined;

  /**
   * Initiate (or join) a fetch for `key`. Behavior:
   *
   *   - No entry exists → call `fetcher()`, cache the promise as
   *     pending, return the promise.
   *   - Entry is `pending` → return the in-flight promise (the
   *     supplied `fetcher` is ignored; idempotent on key).
   *   - Entry is `value` → return a resolved promise of the cached
   *     value (`fetcher` ignored).
   *   - Entry is `error` → return a rejected promise of the cached
   *     error (`fetcher` ignored).
   *
   * Invalidate via `invalidate(key)` first to force a re-fetch.
   */
  fetch<T>(key: string, fetcher: () => Promise<T>, options?: DataResolveOptions): Promise<T>;

  /**
   * Notify when the entry for `key` changes state (value / pending /
   * error / invalidated). Compilers use this to trigger re-render
   * on cache mutation. Returns an unsubscribe function.
   */
  subscribe(key: string, listener: () => void): Unsubscribe;

  /** Invalidate a cache entry. Next `fetch(key, …)` re-fetches. */
  invalidate(key: string): void;

  /** Invalidate every entry whose `tag` matches. */
  invalidateTag(tag: string): void;

  /** Cache probe (does not start a fetch). True iff a fresh `value` entry exists. */
  has(key: string): boolean;
}

/**
 * Tagged-union shape returned by {@link DataBridge.peek}. Compilers
 * dispatch on `kind` to translate cache state into their own
 * async idiom (throw for React Suspense, wrap in Observable for
 * Angular, etc.).
 */
export type DataEntry<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "pending"; readonly promise: Promise<T> }
  | { readonly kind: "error"; readonly error: unknown };

export interface DataResolveOptions {
  /** Milliseconds; after which `has(key)` returns false. */
  readonly ttl?: number;
  /** Group tag for batch invalidation via `invalidateTag`. */
  readonly tag?: string;
}

// ============================================================================
// Timeline bridge
// ============================================================================

// The `TimelineBridge` / `TimelineSnapshot` / `TimelineEntrySummary` shapes
// retired in ADR 26 Step 5a. The timeline now lives in a full harness
// (`TimelineHarnessProtocol`) and exposes the canonical `TimelineEntry[]`
// shape directly — no summary projection. See ./timeline-harness.ts.

// ============================================================================
// Knob metadata (descriptors, value primitives)
// ============================================================================
//
// The full knob harness contract — including `set` / `register` / `dispatch`
// methods — lives in `./knobs-harness.ts` (`KnobsHarnessProtocol`). The
// types below carry the metadata shared between authors (declaring a
// knob's shape) and the harness (validating + presenting it).

/**
 * Semantic categorization of a knob's value, derived from its `valueType`
 * + constraints. Drives the model-facing `knob_set` tool description
 * and the default `<Knobs />` section formatter.
 *
 *   - `toggle`  boolean
 *   - `range`   number with `min` and/or `max`
 *   - `number`  unconstrained number
 *   - `select`  string with non-empty `options`
 *   - `text`    unconstrained string
 */
export type KnobSemanticType = "toggle" | "range" | "number" | "select" | "text";

/**
 * Primitive value cell a knob carries. Wire-safe.
 */
export type KnobValueType = "string" | "number" | "boolean";

export type KnobPrimitive = string | number | boolean;

/**
 * Descriptor payload supplied to `KnobBridge.register`. The bridge
 * synthesizes the full {@link KnobDescriptor} (which includes `id` +
 * current `value`) from this payload.
 *
 * All fields are optional. Validation MAY rely on whichever subset the
 * caller supplied — the bridge does not enforce shape consistency
 * beyond what's declared. v1 parity field-for-field (see
 * `packages/core/src/hooks/knob.ts`).
 */
export interface KnobRegistration {
  readonly description?: string;
  readonly defaultValue?: KnobPrimitive;
  readonly valueType?: KnobValueType;
  /** Logical grouping for batch dispatch via `knob_set(group, value)`. */
  readonly group?: string;
  /** Enum constraint. The model's `knob_set` tool surfaces these as options. */
  readonly options?: readonly KnobPrimitive[];
  /** Inclusive lower bound (number knobs). */
  readonly min?: number;
  /** Inclusive upper bound (number knobs). */
  readonly max?: number;
  readonly step?: number;
  /** Max string length (string knobs). */
  readonly maxLength?: number;
  /** Regex pattern (string knobs); applied via `new RegExp(pattern)`. */
  readonly pattern?: string;
  readonly required?: boolean;
  /**
   * "Momentary" knob: auto-resets to `defaultValue` after the model reads
   * it. Used for one-shot triggers ("do this once") and edge-triggered
   * events. Reset semantics are owned by `useKnob` / `<Knobs />`, not
   * by the bridge.
   */
  readonly momentary?: boolean;
  /**
   * Hide this knob from the default `<Knobs />` section listing. Useful
   * for internally-managed knobs (e.g., per-message collapse state)
   * that would otherwise clutter the model's view.
   */
  readonly inline?: boolean;
  /**
   * Model-visible but not model-settable. The knob renders in the
   * `<Knobs />` section (with a `read-only` hint) so the model can read
   * the state, but the `knob_set` dispatch pipeline rejects writes by
   * name and skips it in group writes. Only application code mutates it
   * (via `harness.set` / the `useKnob` setter). Verified gates rely on
   * this to keep their state unforgeable.
   */
  readonly readOnly?: boolean;
  /**
   * Custom validator. Return `true` if valid, or an error message
   * string to surface to the model. Non-serializable — cross-process
   * bridges drop this field.
   */
  readonly validate?: (value: KnobPrimitive) => true | string;
  /**
   * Standard-Schema-compliant validator. Accepts Zod / Valibot /
   * ArkType / raw-via-`jsonSchema()` — any library that implements
   * the `StandardSchemaV1` contract. Used for richer validation
   * than the field-level constraints above can express.
   */
  readonly schema?: import("../data/standard-schema.js").StandardSchemaV1;
}

/**
 * Full descriptor returned by `KnobBridge.list`. Combines the
 * registration metadata with the current `value`.
 */
export interface KnobDescriptor extends KnobRegistration {
  readonly id: string;
  readonly value: unknown;
}

// ============================================================================
// State — retired; see StateHarnessProtocol
// ============================================================================
//
// Per ADR 26, `StateBridge` was retired. The session-internal K/V
// surface is now `StateHarnessProtocol` (in `./state-harness.ts`).
// `useSessionState<T>(key, initial)` reads via `useBridges().state`
// against that harness.

// ============================================================================
// Loop bridge
// ============================================================================

/**
 * Imperative tick control. The reactor for `useLoopControl()`.
 *
 * Components inside the compiler can request that the loop continue
 * after the current tick, or stop after the current tick. The bridge
 * forwards these requests to the loop executor. Whether the loop
 * honors them is governed by the loop's own handler/middleware chain
 * (see `05-loop-executor.md`).
 */
export interface LoopBridge {
  /** Request another tick after the current one resolves. */
  continueAfterTick(reason?: string): void;
  /** Request loop termination after the current tick resolves. */
  stopAfterTick(reason?: string): void;
}

// ============================================================================
// Session bridge
// ============================================================================

/**
 * Snapshot view of the current session identity. Read-only.
 */
export interface SessionBridge {
  readonly id: string;
  readonly status: SessionStatus;
  readonly currentTick?: number;
  readonly executionId?: string;
}

export type SessionStatus =
  | "idle"
  | "running"
  /**
   * Running, but blocked on a human — at least one elicitation is outstanding.
   * Distinct from `paused`, which is reserved for an operator explicitly
   * pausing a session: a UI needs to tell "someone stopped this" apart from
   * "someone needs to answer something". Named for the tasks harness's
   * `input_required`, which is the same state one level down.
   */
  | "input_required"
  | "paused"
  /**
   * Paged out — the live harness is gone but the session is not over. Written
   * by `session.close({ reason: "evicted" })`, which is what the app's memory
   * cap and idle sweep pass. A resume brings it back to `idle`; the store's
   * prune sweep passes over it.
   */
  | "hibernated"
  | "completed"
  | "failed"
  /** Hung up. The durable record survives as history; the session does not. */
  | "closed"
  | (string & {});

// ============================================================================
// Sandbox / MCP bridge placeholders
// ============================================================================

// ============================================================================
// Bridge extensibility
// ============================================================================
//
// Extension packages (`@agentick/sandbox`, `@agentick/mcp`,
// `@agentick/subscriptions`, etc.) augment {@link HookBridges} with
// their own typed slots via TypeScript module augmentation:
//
//   declare module "@agentick/spec" {
//     interface HookBridges {
//       readonly sandbox?: SandboxBridge;
//     }
//   }
//
// Adopters who install the package see the slot typed correctly; adopters
// who don't, never see it. The compiler harness threads the bridge bag
// through unchanged — extension React components consume their slot via
// `useBridges().sandbox`.
//
// @see docs/proposals/v2/blueprint/22-state-formatters-reconciler-shape.md

// ============================================================================
// Tool bridge — render-time handler registration
// ============================================================================

/**
 * A session's handle for registering tool handlers from the tree (each
 * mount under its own `handlerRef`, via `mountTool`). The returned
 * `Unsubscribe` is the only teardown; the session releases everything it
 * holds when it closes.
 */
export interface ToolBridge {
  register(
    handlerRef: string,
    handler: import("../data/tool-handler.js").ToolHandler,
    validator?: import("../data/validator.js").Validator,
  ): Unsubscribe;
}

// ============================================================================
// Model bridge — render-time model registration (ADR 56)
// ============================================================================

/**
 * A run-ready model: the executor and the target it calls. Spec types only, so
 * the loop and `compiler-react` handle models without importing `@agentick/model`.
 */
export interface RegisteredModel {
  readonly modelExecutor: ExecutorProtocol<unknown, unknown, LanguageModelExecutionResult>;
  readonly target: ExecutionTarget;
}

/** Seed. Model packages add their adapter type: `@agentick/model` adds `language`. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ModelSources {}

/** Anything a seam accepts as "the model": a run-ready model or an adapter. */
export type ModelSource = RegisteredModel | ModelSources[keyof ModelSources];

export function isRegisteredModel(source: unknown): source is RegisteredModel {
  return (
    typeof source === "object" && source !== null && "modelExecutor" in source && "target" in source
  );
}

/** A model realized from an adapter, plus the release its owner calls when it is superseded. */
export interface RealizedModel extends RegisteredModel {
  release(): Promise<void>;
}

/** Turns an adapter into an executor on the app's substrate, with the app's interceptors and telemetry. */
export type ModelRealizer = (source: Exclude<ModelSource, RegisteredModel>) => RealizedModel;

/**
 * Maps the `modelRef` a render declares to the live model behind it (ADR 56).
 * Registering an adapter defers realization to the first `resolve`; the
 * returned `Unsubscribe` retires the entry.
 */
export interface ModelBridge {
  register(modelRef: string, source: ModelSource): Unsubscribe;
  resolve(modelRef: string): RegisteredModel | undefined;
}

/**
 * The `model:resolve` command input: every layer's candidate for one step.
 * The default answer is `tree ?? send ?? session`; the session layer holds
 * the app default unless the session set its own.
 */
export interface ModelResolveInput {
  readonly sessionId: string;
  readonly executionId?: string;
  readonly tickId?: string;
  readonly tree?: RegisteredModel;
  readonly send?: RegisteredModel;
  readonly session?: RegisteredModel;
}
