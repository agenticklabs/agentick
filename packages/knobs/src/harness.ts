/**
 * KnobsHarness — model-visible reactive state as a full harness.
 *
 * Implements {@link KnobsHarnessProtocol}. Extends `BaseHarness<"knobs">`
 * so its writes participate in the substrate's full Operation contract
 * (requested → terminal envelopes, lifecycle handlers, middleware,
 * idempotency replay, journaling).
 *
 *   Sync surface     — get / has / list / subscribe / subscribeAll.
 *                       Reads from local Map; no envelopes; cheap.
 *   Async surface    — set / register / dispatch. Each runs through
 *                       `runOperation`; the terminal envelope IS the
 *                       change-event audit trail.
 *
 * Inbox routing — three message types reach the harness over its
 * address (`knobs:{scopeId}`):
 *
 *   - `"knobs:set"`       → invokes {@link set}
 *   - `"knobs:register"`  → invokes {@link register}
 *   - `"knobs:dispatch"`  → invokes {@link dispatch}
 *
 * The cluster case: an admin dashboard on a remote node sends an
 * inbox message addressed to this harness; the cluster substrate
 * routes it; the handler runs the same Operation that an in-process
 * call would.
 *
 * Checkpoint — `persist()` flushes the value store, `hydrate()` rebuilds the
 * projection from it. Descriptors are never persisted;
 * components re-declare them on remount.
 *
 * Layer chain — the harness optionally resolves over an
 * ordered `[parent, self]` chain: a read-only fallback `parentLayer`
 * shadowed by this (self) layer. Reads (`get` / `has` / `list`) fall
 * through to the parent when self has no entry; self always shadows
 * parent by id. Writes (`set` / `register`) mutate SELF ONLY — the parent
 * is never touched. Critically, the checkpoint covers the SELF layer ONLY:
 * a session must not flush inherited (app-scoped) state, which checkpoints at
 * the parent's own scope. Today the parent is
 * absent everywhere (the session constructs its knobs with
 * `parentLayer` undefined), so the chain is just `[self]` and behavior is
 * byte-identical to a single layer — the seam merely lets a future app
 * tier drop in with no rewrite. (Named `parentLayer` — the parent *knob layer*
 * in a value-resolution cascade — to distinguish it from the harness scope
 * hierarchy that the interceptor/hook construction-fold threads.)
 */

import { Effect } from "effect";
import {
  BaseHarness,
  type BaseHarnessOptions,
  type Middleware,
  type Unsubscribe,
  reserveChannel,
} from "@agentick/runtime";
import type {
  AgentContext,
  AgentContextContributor,
  BranchCapable,
  BranchCtx,
  CheckpointCapable,
  DropCapable,
  DropCtx,
  CollectionMutation,
  ContentBlock,
  EventBus,
  HydrateCtx,
  KnobDescriptor,
  KnobPrimitive,
  KnobRegistration,
  KnobValueType,
  KnobsDispatchInput,
  KnobsFx,
  KnobsHarnessProtocol,
  KnobsRegisterInput,
  KnobsSetInput,
  MessageEnvelope,
  MessageHandlerError,
  MessageInbox,
  OperationJournal,
  PersistCtx,
  PlacementSource,
  ReconcileDiagnostic,
  RenderPass,
  Store,
  StoreCtx,
} from "@agentick/spec";
import { HandlerError, ValidationFailed } from "@agentick/spec";
import { changeKind, type ChangeEvent } from "@agentick/pubsub";
import { generateId, isEqual, positionalInput, type JsonPatchOp } from "@agentick/utils";
import { View } from "@agentick/store";
import type { ChannelSnapshotProvider } from "@agentick/spec";
import * as blocks from "@agentick/spec/blocks";
import { knobRegistration, type KnobOptions, type KnobReader } from "./knob.js";
import {
  KNOBS_STATE_CHANNEL,
  KNOBS_STATE_CHANNEL_FQN,
  knobPointer,
  toWireDescriptor,
  type KnobsStateFrame,
  type KnobsStateSnapshotFrame,
  type WireKnobDescriptor,
} from "./channel.js";
import {
  createKnobStore,
  knobsScope,
  knobStoreKey,
  type KnobEntry,
  type KnobStoreQuery,
} from "./store.js";

declare module "@agentick/runtime" {
  interface CommandRegistry {
    "knobs:set": { input: KnobsSetInput; output: void };
    "knobs:register": { input: KnobsRegisterInput; output: void };
    "knobs:dispatch": { input: KnobsDispatchInput; output: readonly ContentBlock[] };
  }
}

reserveChannel(KNOBS_STATE_CHANNEL);

// ============================================================================
// Harness
// ============================================================================

/**
 * Construction options for {@link KnobsHarness}. Minimal today — knobs takes its
 * substrate + layer-chain parent positionally; this carries the resolved
 * hook layer forwarded by the SessionHarness (via `buildSessionBridges`).
 */
/**
 * `extends BaseHarnessOptions` so every slot the base accepts — `parentScope`,
 * `principal`, telemetry, metadata, the interceptor fold — arrives without being
 * re-declared here and re-forwarded by hand. Standing alone, this interface silently
 * dropped every base option a caller passed, and the next thing the base gains would
 * be dropped the same way.
 */
export interface KnobsHarnessOptions extends BaseHarnessOptions<unknown, "knobs"> {
  /**
   * Resolved interceptor snapshot — the
   * session's resolved interceptors (guards, `.use` transforms, AND declarative
   * command hooks adapted to op-scoped middleware), folded in at construction
   * and forwarded to {@link BaseHarness} so `session.use()` / `app.use()` and the
   * app/session `hooks` config all wrap `knobs:set`. Defaults to `[]`.
   */
  readonly inheritedInterceptors?: readonly Middleware<unknown, unknown, unknown>[];
  /**
   * LIVE interceptor parent — the SessionHarness, so a LATER
   * `session.use()` / `session.guard()` / `session.hook()` (or an app one that
   * folded into the session) reaches this per-session bridge too. Forwarded to
   * {@link BaseHarness}.
   */
  readonly interceptorParent?: BaseHarness;
  /**
   * Durable backing for knob VALUES. Defaults
   * to a fresh per-harness in-memory {@link createKnobStore}. The store holds
   * `{ scope, id, value }` cells only — descriptors are tree-derived and never
   * stored. It is the durable truth; the synchronous {@link View} is its sync
   * read cache (reads never touch the store). Typed against the `Store` SEAM —
   * a durable adapter need only implement `query`/`mutate`.
   *
   * The store must OUTLIVE the harness for values to survive an evict/resume
   * cycle: the checkpoint contract carries no value across the seam, so a
   * per-harness default store means `hydrate()` finds nothing. Cells are keyed
   * by harness scope, so ONE injected app-scoped store serves every session.
   */
  readonly store?: Store<KnobEntry, KnobStoreQuery, CollectionMutation<KnobEntry>>;
}

export class KnobsHarness
  extends BaseHarness<"knobs">
  implements
    KnobsHarnessProtocol,
    ChannelSnapshotProvider,
    CheckpointCapable,
    BranchCapable,
    DropCapable,
    PlacementSource,
    AgentContextContributor
{
  /** The durable truth. Held alongside {@link view} because {@link branch} copies at the store layer. */
  private readonly store: Store<KnobEntry, KnobStoreQuery, CollectionMutation<KnobEntry>>;

  /**
   * The synchronous {@link View} of the value store — ONE primitive that
   * collapses the three fields this used to hand-roll (a `CollectionProjection`
   * for the sync cache + write-through, a `KeyedNotifier` for render pings, a
   * `ChangeNotifier` for the typed StateDelta stream). `get` / `has` / `list` /
   * `subscribe` read it during render (sync, never async-through-the-store);
   * `applySet` / `applyRegister` write through it (sync cache first, durable
   * `{ id, value }` store off the critical path via the `query`/`mutate` seam),
   * and each single write pings the id AND emits the typed change the
   * constructor-wired StateDelta channel projects. The store holds value cells
   * only — descriptors are tree-derived and merged over them at read time.
   */
  private readonly view: View<KnobEntry, KnobEntry, KnobStoreQuery, CollectionMutation<KnobEntry>>;
  private descriptors = new Map<string, KnobRegistration>();
  /** The ids the last committed render declared. */
  private treeDeclared: ReadonlySet<string> = new Set();
  /** Those of them declared after a knobs placement; a placement lists them from the next render. */
  private trailing: ReadonlySet<string> = new Set();

  /**
   * Optional read-only fallback LAYER. Reads fall
   * through here when self has no entry; self shadows it by id. Never
   * mutated — writes hit SELF only. Absent today ⇒ single-layer behavior
   * (see class doc).
   *
   * This is the parent *knob layer* in a value-resolution cascade — distinct
   * from the harness scope hierarchy (whose interceptor/hook inheritance is a
   * construction-fold), hence the disambiguating name.
   */
  private readonly parentLayer?: KnobsHarnessProtocol;

  /**
   * Cached snapshot for `list()`. Invalidated on every mutation so that
   * `useSyncExternalStore` consumers see stable references between
   * mutations (and a fresh reference after one).
   */
  private listCache: readonly KnobDescriptor[] | null = null;

  /**
   * Monotonic frame counter for the `knobs-state` channel. Every
   * emitted snapshot/delta frame carries the incremented value so a
   * subscriber can detect a dropped frame and re-seed from a snapshot.
   */
  private stateVersion = 0;

  get id(): string {
    return this.scopeId;
  }

  /**
   * Declared commands — pure layer logic in the handlers; the
   * registry owns construction, inbox routing, and enumeration.
   * `set`'s body is the mutation: lifecycle handlers fire first
   * (`before` can veto), middleware wraps, the terminal envelope
   * publishes after — by resolution the value is set, listeners have
   * fired, and the audit envelope is on the bus + journal.
   * `dispatch` keeps v1 knob_set semantics: the Operation succeeds
   * either way; the result blocks distinguish validation failure from
   * successful mutation.
   */
  readonly set: KnobsHarnessProtocol["set"];
  readonly register: (input: KnobsRegisterInput) => Promise<void>;
  readonly dispatch: (input: KnobsDispatchInput) => Promise<readonly ContentBlock[]>;

  constructor(
    scopeId: string,
    journal: OperationJournal,
    bus: EventBus,
    inbox: MessageInbox,
    parentLayer?: KnobsHarnessProtocol,
    options: KnobsHarnessOptions = {},
  ) {
    // Forward the WHOLE bag: nothing to enumerate, so nothing to forget. Every
    // hand-picked `super({ inheritedInterceptors, interceptorParent })` was a place a
    // new base option would silently vanish — and `parentScope` did exactly that.
    super("knobs", scopeId, journal, bus, inbox, options);
    this.parentLayer = parentLayer;
    this.store = options.store ?? createKnobStore();
    this.view = View.collection(this.store, (entry) => entry.id);
    // NO scope factory. The owning session is folded into the resolved op scope from
    // the harness's construction-bound `parentScope` (BaseHarness), so a command that
    // adds no dims of its own declares nothing. Every command here previously carried
    // `() => ({ sessionId: this.scopeId })` — the COMPOSED key `<sessionId>:knobs`,
    // which no session-scoped subscription can match.
    const set = this.command({
      name: "knobs:set",
      // VERB-MATRIX ratified wire row (#140/#141) — grantable, deny-by-default.
      exposure: "wire",
      // Run B: read the ENRICHED store-ctx inside the fiber (carries the live
      // op's `opId` etc.) and thread it to the mutation, instead of the helper
      // synthesizing a construction-only base ctx.
      handler: (i: KnobsSetInput) =>
        Effect.gen(this, function* () {
          const descriptor = this.list().find((knob) => knob.id === i.id);
          const reason = descriptor ? validateValue(descriptor, i.value) : null;
          if (reason) return yield* Effect.fail(new ValidationFailed({ id: i.id, reason }));
          this.applySet(i, yield* this.storeCtxEffect());
        }),
    });
    this.set = async (...args: unknown[]) =>
      set(positionalInput<KnobsSetInput>("knobs.set", ["id", "value"], args));
    this.register = this.command({
      name: "knobs:register",
      handler: (i: KnobsRegisterInput) =>
        Effect.gen(this, function* () {
          this.applyRegister(i, yield* this.storeCtxEffect());
        }),
    });
    this.dispatch = this.command({
      name: "knobs:dispatch",
      handler: (i: KnobsDispatchInput) =>
        Effect.gen(this, function* () {
          return this.executeDispatch(i, yield* this.storeCtxEffect());
        }),
    });
    // Wire the StateDelta (ADR 73) projection onto the view's change stream:
    // each single write emits a semantic ChangeEvent; this projection derives
    // the JSON-Patch op. Decoupled so additional projections attach to the same
    // stream without touching the mutation logic. (Bulk paths — hydrate's
    // replace — are change-silent; the harness emits its own snapshot frame.)
    this.view.onChange((change) => this.projectStateDelta(change));
  }

  /**
   * The Effect-canonical async surface (the dual-typed edge) —
   * the composable Effect twins of `set` / `register` / `dispatch`. An
   * in-process caller reaches these to compose a knobs write into a
   * larger Effect (`yield* knobs.fx.set(...)`) and stay in one fiber
   * tree; the plain `knobs.set(...)` Promise methods are the derived
   * edge facade (`runPromise` at the boundary). Both dispatch the SAME
   * declared command — `fx` is the sugar over `commandEffect`, typed via
   * {@link KnobsFx}.
   */
  get fx(): KnobsFx {
    return this.fxProxy() as unknown as KnobsFx;
  }

  // ─────────── Sync surface ───────────

  readonly placement = {
    key: "knobs",
    unplaced: (pass: RenderPass) => {
      const ids = this.visible(this.withTree(pass.record(this, renderedKnobs).declared))
        .filter((knob) => knob.inline !== true)
        .map((knob) => knob.id);
      if (ids.length === 0) return undefined;
      return {
        message: `${ids.length} registered knobs (${ids.join(", ")}), but nothing places the knobs section, so the model can't see or set them.`,
        count: ids.length,
      };
    },
  };

  agentContext(pass?: RenderPass): Pick<AgentContext, "knob"> {
    const rendered = pass?.record(this, renderedKnobs);
    const knob = (id: string, initial: KnobPrimitive, options?: KnobOptions) => {
      if (pass !== undefined && rendered !== undefined) {
        declare(rendered, pass, id, knobRegistration(initial, options));
      }
      return this.get(id) ?? initial;
    };
    const list = () => {
      if (rendered === undefined) return this.list();
      rendered.readers.push({ after: [...rendered.declared.keys()].at(-1) });
      const seen = this.withTree(rendered.declared);
      for (const id of this.trailing) {
        const descriptor = this.descriptors.get(id);
        if (descriptor !== undefined && !seen.has(id)) seen.set(id, descriptor);
      }
      return this.visible(seen);
    };
    return { knob: Object.assign(knob, { list }) as KnobReader };
  }

  commitRender(pass: RenderPass): void {
    const { declared, trailing } = pass.record(this, renderedKnobs);
    const previous = this.descriptors;
    const released = [...this.treeDeclared].filter((id) => !declared.has(id));
    this.descriptors = this.withTree(declared);
    this.treeDeclared = new Set(declared.keys());
    this.trailing = trailing;
    this.listCache = null;
    const ctx = this.storeCtx();
    for (const id of released) this.view.deleteSync(id, ctx);
    for (const [id, descriptor] of declared) {
      if (!isEqual(previous.get(id), descriptor)) this.applyRegister({ id, descriptor }, ctx);
    }
  }

  get(id: string): KnobPrimitive | undefined {
    // Self shadows parent; fall through only when self has no cell.
    return this.view.hasSync(id) ? this.view.getSync(id)?.value : this.parentLayer?.get(id);
  }

  has(id: string): boolean {
    return this.view.hasSync(id) || (this.parentLayer?.has(id) ?? false);
  }

  list(): readonly KnobDescriptor[] {
    this.listCache ??= this.visible(this.descriptors);
    return this.listCache;
  }

  /** Committed out-of-tree descriptors, then `declared` in tree order. */
  private withTree(declared: ReadonlyMap<string, KnobRegistration>): Map<string, KnobRegistration> {
    const out = new Map([...this.descriptors].filter(([id]) => !this.treeDeclared.has(id)));
    for (const [id, descriptor] of declared) out.set(id, descriptor);
    return out;
  }

  private visible(descriptors: ReadonlyMap<string, KnobRegistration>): KnobDescriptor[] {
    // Ordered layer chain `[parent, self]`: parent rows first, then self
    // rows override in place (self shadows parent by id, self wins). A
    // Map keyed by id preserves the parent's position on override and
    // appends self-only ids. Absent parent ⇒ just self (unchanged).
    const byId = new Map<string, KnobDescriptor>();
    if (this.parentLayer) {
      for (const descriptor of this.parentLayer.list()) byId.set(descriptor.id, descriptor);
    }
    // A value cell with no descriptor (seeded, or hydrated for a knob no render declares yet) is not a knob.
    for (const [id, descriptor] of descriptors) {
      byId.set(id, { id, value: this.get(id) ?? descriptor.defaultValue, ...descriptor });
    }
    return [...byId.values()];
  }

  subscribe(id: string, listener: () => void): Unsubscribe {
    return this.view.subscribe(id, listener);
  }

  subscribeAll(listener: () => void): Unsubscribe {
    return this.view.subscribeAll(listener);
  }

  /**
   * Subscribe to the typed change stream (the notify seam). Each set /
   * register / dispatch that mutates a cell emits a `ChangeEvent`
   * (`{ key, value?, prev? }`) carrying the delta. Read-only and
   * fire-and-forget — an observer cannot affect the mutation. This is the
   * seam projections (StateDelta, timeline events, AG-UI) attach to;
   * `subscribe` above is the bare render-ping twin.
   *
   * TODO(notify-seam): promote to `KnobsHarnessProtocol` when a
   * protocol-typed (cross-package) projection needs it — class-only until a
   * consumer exists.
   */
  onChange(listener: (change: ChangeEvent<KnobPrimitive>) => void): Unsubscribe {
    // The view's change stream is ENTRY-typed (`{ id, value }`); the public
    // notify seam is VALUE-typed. Project entry → primitive, preserving
    // key-presence (`"value"`/`"prev" in c`) so add/update/remove classify the
    // same as before the View collapse.
    return this.view.onChange((c) => listener(toValueChange(c, (e) => e.value)));
  }

  /**
   * Install caller-supplied values — the construction seed
   * (`withKnobs({ initial })`, `CreateSessionInput.initialKnobs`). UPSERT, not
   * replace: a knob the seed does not name keeps whatever `hydrate` loaded, and
   * each seeded cell writes through so it is durable like any other write.
   */
  seed(values: Readonly<Record<string, KnobPrimitive>>): void {
    this.listCache = null;
    const ctx = this.storeCtx();
    for (const [id, value] of Object.entries(values)) this.view.write(this.cell(id, value), ctx);
  }

  // ─────────── Checkpoint (CheckpointCapable) ───────────

  /**
   * The durability barrier: await every store write this harness kicked off the
   * critical path and surface the first failure. Rejecting here aborts the
   * caller's eviction — an un-flushed knob value must never be followed by an
   * unmount.
   */
  async persist(_ctx: PersistCtx): Promise<void> {
    await this.view.flush();
  }

  /**
   * Rebuild the sync projection from this harness's store partition. REPLACE
   * semantics — the store is the authority, so a cell it does not hold is
   * dropped from the projection. Invalidate `listCache` BEFORE the load so a
   * `useSyncExternalStore` consumer reading during the ping sees the hydrated
   * list.
   *
   * Emits the `knobs-state` snapshot frame: a resumed session's subscribers
   * hold pre-hydrate state and a wholesale rebuild is one aggregate frame,
   * never N per-key deltas.
   */
  async hydrate(ctx: HydrateCtx): Promise<void> {
    this.listCache = null;
    await this.view.hydrate({ scope: this.scopeId }, ctx.storeCtx, { replace: true });
    this.publishStateFrame(this.freshStateFrame());
  }

  /**
   * Copy the SOURCE session's cells onto this harness's partition — the fork
   * transport. A store-layer copy: nothing crosses the seam,
   * and the projection is deliberately left alone because the fork path always
   * runs `hydrate` after the branch fan-out.
   *
   * Idempotent by non-empty partition: a second branch into a scope that
   * already holds cells resolves without effect, so a retried fork never
   * clobbers writes the child made after the first one.
   */
  async branch(ctx: BranchCtx): Promise<void> {
    const mine = await this.store.query({ scope: this.scopeId }, ctx.storeCtx);
    if (mine.length > 0) return;
    const source = await this.store.query({ scope: knobsScope(ctx.from.sessionId) }, ctx.storeCtx);
    for (const entry of source) {
      await this.store.mutate({ put: { ...entry, scope: this.scopeId } }, ctx.storeCtx);
    }
  }

  /**
   * Delete this harness's partition — the destroy transport.
   * The store is shared app-wide, so only the cells this scope owns go; a
   * sibling session's partition is untouched. The projection is left alone
   * because destroy unmounts the session immediately after.
   */
  async dropScope(ctx: DropCtx): Promise<void> {
    const mine = await this.store.query({ scope: this.scopeId }, ctx.storeCtx);
    for (const entry of mine) {
      await this.store.mutate({ delete: knobStoreKey(this.scopeId, entry.id) }, ctx.storeCtx);
    }
  }

  /** The current state as a NEW frame — advances the version (a wholesale rebuild). */
  private freshStateFrame(): KnobsStateSnapshotFrame {
    return { ...this.stateSnapshotFrame(), version: ++this.stateVersion };
  }

  // ─────────── State channel (ADR 73) ───────────

  /**
   * The channel this harness owns — {@link ChannelSnapshotProvider}. The
   * session's `channelSnapshot("knobs-state")` renders {@link
   * channelSnapshotPayload} into the opening frame a fresh subscriber
   * receives before any live delta.
   */
  readonly snapshotChannel = KNOBS_STATE_CHANNEL;

  /**
   * {@link ChannelSnapshotProvider} — the current knob store as the
   * channel's opening frame. Delegates to {@link stateSnapshotFrame} (reads
   * the current version; does not advance it — this is an observation).
   */
  channelSnapshotPayload(): unknown {
    return this.stateSnapshotFrame();
  }

  /**
   * Current full state as a snapshot frame — the seed a late subscriber
   * applies before consuming live deltas. The channel is append-only and
   * bus-only (unjournaled); a subscriber that joins mid-session, or detects
   * a `version` gap, re-seeds from this. Reads the current version (does not
   * advance it — this is an observation, not a new frame).
   */
  stateSnapshotFrame(): KnobsStateSnapshotFrame {
    return {
      kind: "snapshot",
      version: this.stateVersion,
      values: this.currentValues(),
      descriptors: this.wireDescriptors(),
    };
  }

  /** Every knob id → its current value, self layer only. */
  private currentValues(): Readonly<Record<string, KnobPrimitive>> {
    const out: Record<string, KnobPrimitive> = {};
    for (const { id, value } of this.view.listSync()) out[id] = value;
    return out;
  }

  /**
   * The current descriptor set projected for the wire — every
   * knob's full {@link WireKnobDescriptor} (id, value, declared metadata), the
   * non-serializable `validate`/`schema` stripped. Derived from `list()` (the
   * layer-resolved descriptors+values the model sees), so it reflects the
   * parent-layer cascade identically.
   */
  private wireDescriptors(): readonly WireKnobDescriptor[] {
    return this.list().map(toWireDescriptor);
  }

  private emitStateDelta(ops: readonly JsonPatchOp[]): void {
    this.publishStateFrame({ kind: "delta", version: ++this.stateVersion, ops });
  }

  /**
   * The single StateDelta subscriber on the view's change stream (wired in the
   * constructor). The stream is ENTRY-typed (`{ id, value }`); classify via
   * `changeKind` (the entry object is present on add/update, absent on the
   * remove a released knob emits) and unwrap the primitive for the op value.
   */
  private projectStateDelta(change: ChangeEvent<KnobEntry>): void {
    const path = knobPointer(change.key);
    const kind = changeKind(change);
    const op: JsonPatchOp =
      kind === "remove"
        ? { op: "remove", path }
        : { op: kind === "add" ? "add" : "replace", path, value: change.value!.value };
    this.emitStateDelta([op]);
  }

  /**
   * Fan a state frame onto the substrate channel. Fire-and-forget, bus-only
   * (`phase: "delta"` is unjournaled per the default policy) — mirrors the
   * TasksHarness channel fan. Knob state is low-frequency, so we publish
   * unconditionally rather than probe for subscribers.
   */
  private publishStateFrame(frame: KnobsStateFrame): void {
    this.runDetached(
      this.bus.append({
        id: generateId(),
        surface: "session",
        name: KNOBS_STATE_CHANNEL_FQN,
        phase: "delta",
        timestamp: Date.now(),
        // Stamped explicitly because this is a RAW `bus.append` — it bypasses both
        // `makeEvent` and `emitSignal`, so the construction-bound scope is not folded
        // in for it. `parentScope`, never `this.scopeId`: this frame IS the knobs
        // state channel a client subscribes to per session, so the composed key
        // (`<sessionId>:knobs`) made it unreachable — the whole reason the client-side
        // knob projection never received anything.
        scope: this.parentScope ?? {},
        payload: frame,
      } as Parameters<typeof this.bus.append>[0]),
      "knobs state frame",
    );
  }

  // ─────────── Inbox routing ───────────

  /**
   * `knobs:set` / `knobs:register` / `knobs:dispatch` are declared
   * commands — routed by the BaseHarness command registry before this
   * fallthrough. Only unknown types land here.
   */
  protected handleMessage(
    msg: MessageEnvelope,
  ): Effect.Effect<unknown, MessageHandlerError, never> {
    return Effect.fail(new HandlerError({ cause: `Unknown knobs message type: ${msg.type}` }));
  }

  // ─────────── Internals ───────────

  private applySet(input: KnobsSetInput, ctx: StoreCtx = this.storeCtx()): void {
    // One write through the view: sync cache first (reads reflect it now),
    // durable store off the critical path via the seam, a render ping, and the
    // typed change the constructor-wired StateDelta channel projects — the whole
    // trio (dual-write + fireListeners + emitChange) collapsed. Invalidate
    // `listCache` BEFORE the write so a subscriber that reads during the ping
    // sees the fresh list. `ctx` is the enriched store-ctx the command handler
    // read inside the fiber (carrying the live op's `opId`); a direct caller
    // with no fiber falls back to base.
    this.listCache = null;
    this.view.write(this.cell(input.id, input.value), ctx);
  }

  /** A stored cell, stamped with this harness's store partition. */
  private cell(id: string, value: KnobPrimitive): KnobEntry {
    return { scope: this.scopeId, id, value };
  }

  private applyRegister(input: KnobsRegisterInput, ctx: StoreCtx = this.storeCtx()): void {
    this.descriptors.set(input.id, input.descriptor);
    const defaultValue = input.descriptor.defaultValue;
    // A registration that SEEDS a default (no prior cell) is a value mutation:
    // write through the view (ping + `add` change). A descriptor-only
    // registration mutates no cell → a bare render ping only (no store write, no
    // change). Invalidate `listCache` BEFORE either so a subscriber re-reads.
    const applied = !this.view.hasSync(input.id) && defaultValue !== undefined;
    this.listCache = null;
    if (applied) {
      this.view.write(this.cell(input.id, defaultValue), ctx);
    } else {
      this.view.notify(input.id);
    }
  }

  /**
   * Validation + dispatch — matches the v1 `knob_set` tool pipeline
   * field for field: exactly-one(name, group) → exists → type → options
   * → bounds → length/pattern → custom `validate`. On failure, returns
   * an error ContentBlock array; on success, mutates + returns a
   * confirmation message.
   */
  private executeDispatch(
    input: KnobsDispatchInput,
    ctx: StoreCtx = this.storeCtx(),
  ): readonly ContentBlock[] {
    const hasName = input.name !== undefined && input.name !== "";
    const hasGroup = input.group !== undefined && input.group !== "";

    if (hasName && hasGroup) return err("Provide either name or group, not both.");
    if (!hasName && !hasGroup) return err("Provide either name or group.");

    const all = this.list();

    if (hasName) {
      const knob = all.find((k) => k.id === input.name);
      if (!knob) {
        return err(`Unknown knob "${input.name}". Available: ${all.map((k) => k.id).join(", ")}`);
      }
      if (knob.readOnly) {
        return err(
          `Knob "${knob.id}" is read-only — it is managed by the application and cannot be set.`,
        );
      }
      const reason = validateValue(knob, input.value);
      if (reason) return err(reason);
      this.applySet({ id: knob.id, value: input.value }, ctx);
      return [blocks.text(`Set ${knob.id} to ${fmt(input.value)}.`)];
    }

    // Group dispatch: read-only knobs are excluded from group writes;
    // type-check the remaining group first; mutate atomically.
    const members = all.filter((k) => k.group === input.group);
    const targets = members.filter((k) => !k.readOnly);
    if (targets.length === 0) {
      return err(
        members.length > 0
          ? `All knobs in group "${input.group}" are read-only — they are managed by the application and cannot be set.`
          : `No knobs found in group "${input.group}".`,
      );
    }
    const expected = targets[0]!.valueType;
    for (const t of targets) {
      if (t.valueType !== expected) {
        return err(
          `Type mismatch in group "${input.group}": "${t.id}" is ${t.valueType}, expected ${expected}.`,
        );
      }
    }
    for (const t of targets) {
      const reason = validateValue(t, input.value);
      if (reason) return err(reason);
    }
    for (const t of targets) this.applySet({ id: t.id, value: input.value }, ctx);
    const names = targets.map((t) => t.id).join(", ");
    return [
      blocks.text(
        `Set ${targets.length} knobs in group "${input.group}" to ${fmt(input.value)}: ${names}.`,
      ),
    ];
  }
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Project an ENTRY-typed change (the view's `{ id, value }` stream) onto a
 * VALUE-typed one (the public notify seam), preserving KEY-PRESENCE so
 * add/update/remove classify identically — `"value" in c` / `"prev" in c`, NOT
 * `!== undefined` (a stored value may legitimately be `undefined`).
 */
function toValueChange<T, V>(c: ChangeEvent<T>, valueOf: (t: T) => V): ChangeEvent<V> {
  const out: { key: string; value?: V; prev?: V } = { key: c.key };
  if ("value" in c) out.value = valueOf(c.value as T);
  if ("prev" in c) out.prev = valueOf(c.prev as T);
  return out;
}

function err(text: string): readonly ContentBlock[] {
  return [blocks.text(text)];
}

function fmt(value: unknown): string {
  return typeof value === "string" ? `"${value}"` : String(value);
}

function validateValue(desc: KnobDescriptor, value: KnobPrimitive): string | null {
  const expected: KnobValueType | undefined = desc.valueType;
  if (expected && typeof value !== expected) {
    return `Invalid type for "${desc.id}". Expected ${expected}, got ${typeof value}.`;
  }
  if (desc.options && desc.options.length > 0 && !desc.options.some((o) => o === value)) {
    return `Invalid value for "${desc.id}". Valid options: ${desc.options.map(fmt).join(", ")}`;
  }
  if (typeof value === "number") {
    if (desc.min !== undefined && value < desc.min) {
      return `Value for "${desc.id}" must be >= ${desc.min}. Got ${value}.`;
    }
    if (desc.max !== undefined && value > desc.max) {
      return `Value for "${desc.id}" must be <= ${desc.max}. Got ${value}.`;
    }
  }
  if (typeof value === "string") {
    if (desc.maxLength !== undefined && value.length > desc.maxLength) {
      return `Value for "${desc.id}" exceeds max length of ${desc.maxLength}. Got ${value.length} chars.`;
    }
    if (desc.pattern !== undefined && !new RegExp(desc.pattern).test(value)) {
      return `Value for "${desc.id}" does not match pattern: ${desc.pattern}`;
    }
  }
  if (desc.validate) {
    const result = desc.validate(value);
    if (result !== true) return `Validation failed for "${desc.id}": ${result}`;
  }
  return null;
}

/** A reader of the render's knobs, positioned by the knob declared just before it in tree order. */
interface KnobsReader {
  readonly after: string | undefined;
}

interface RenderedKnobs {
  readonly declared: Map<string, KnobRegistration>;
  readonly readers: KnobsReader[];
  readonly trailing: Set<string>;
}

function renderedKnobs(): RenderedKnobs {
  return { declared: new Map(), readers: [], trailing: new Set() };
}

/**
 * A reader sees the declarations that precede it in tree order (parent before
 * children, siblings in order). The first declaration of an id wins, as with
 * duplicate tool names.
 */
function declare(
  rendered: RenderedKnobs,
  pass: RenderPass,
  id: string,
  registration: KnobRegistration,
): void {
  const first = rendered.declared.get(id);
  if (first === undefined) {
    // TODO(async-materialize): assumes execution order is tree order; concurrent siblings must make a reader wait for the declarations that precede it.
    const reader = rendered.readers.length;
    if (reader > 0) {
      pass.report(declaredAfterPlacement(id, reader, rendered.readers[reader - 1]!));
      rendered.trailing.add(id);
    }
    rendered.declared.set(id, registration);
    return;
  }
  if (!isEqual(first, registration)) pass.report(duplicateKnob(id));
}

const declaredAfterPlacement = (
  id: string,
  reader: number,
  { after }: KnobsReader,
): ReconcileDiagnostic => ({
  severity: "warning",
  code: "KNOB_DECLARED_AFTER_PLACEMENT",
  message:
    `Knob "${id}" is declared after knobs placement ${reader} ` +
    `(${after === undefined ? "before any knob" : `after knob "${after}"`}) in tree order, ` +
    "so this request does not list it; it lists from the next render, one render behind its declaration. Place the knobs after every component that declares one.",
  metadata: {
    id,
    reader,
    after,
  },
});

const duplicateKnob = (id: string): ReconcileDiagnostic => ({
  severity: "error",
  code: "DUPLICATE_KNOB",
  message: `Knob "${id}" is declared twice in one render with different options; the first in tree order is kept and the rest are dropped.`,
  metadata: { id },
});
