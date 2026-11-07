/**
 * `BaseCompilerHarness` — everything a compiler shares: the op plumbing,
 * context assembly, collect, the placement check and the formatter pass. A
 * compiler implements four members: `createMount`, `renderHost`,
 * `replaceRoot`, `release`.
 */

import { Effect } from "effect";
import {
  BaseHarness,
  generateId,
  runHarnessProtocol,
  type BaseHarnessOptions,
} from "@agentick/runtime";
import type {
  AgentContext,
  CollectTreeInterceptorsInput,
  CompilerFx,
  CompilerInboxMessage,
  CompilerProtocol,
  DispatchLifecycleInput,
  EventBus,
  FormatterRef,
  HookBridges,
  CtxProviders,
  LifecycleProjectionTarget,
  MessageEnvelope,
  MessageHandlerError,
  MessageInbox,
  Middleware,
  MountInput,
  MountResult,
  Operation,
  OperationCtx,
  OperationJournal,
  ReconcileDiagnostic,
  ReconcileErrorChannel,
  RenderContext,
  RenderPass,
  RenderToStringInput,
  RenderToStringResult,
  RenderTreeInput,
  RenderTreeResult,
  RenderedTree,
  RerenderInput,
  SubstrateError,
  TreeHandlerCtx,
  TreeInterceptionSource,
  UnmountInput,
} from "@agentick/spec";
import { HandlerError, NotMounted, ReconcileError, RenderFailed } from "@agentick/spec";
import {
  builtInFormatters,
  formatTree,
  markdownFormatter,
  refOf,
  type DefinedFormatter,
} from "@agentick/formatters";
import { omitUndefined } from "@agentick/utils";

import { assembleAgentContext, assembleHandlerCtx } from "../agent-context.js";
import { InMemoryDataBridge } from "../bridges/in-memory-data-bridge.js";
import { CommandInterceptorRegistry } from "../command-interceptor-registry.js";
import type { DeclarationTargets } from "../declarations.js";
import { LifecycleDispatch } from "../lifecycle-dispatch.js";
import { collect } from "../collect/collect.js";
import type { Contributor } from "../collect/contributor.js";
import { ContributorRegistry } from "../collect/registry.js";
import { createBuiltInRegistry } from "../collect/contributors/built-ins.js";
import { createHostScope, type HostScope } from "../host/host-context.js";
import type { HostInstance } from "../host/host-instance.js";
import { unplacedContent } from "../placement.js";
import { commitRenderPass, createRenderPass } from "../render-pass.js";
import {
  applyFormatters,
  mimeForFormatter,
  resolveFormatterFromMap,
  unresolvedFormatterDiagnostic,
} from "./format-pass.js";

/** What the base keeps for every mount; a compiler's mount state extends it. */
export interface CompilerMount {
  readonly mountId: string;
  readonly bridges: HookBridges;
  readonly rootScope: HostScope;
  renderContext: RenderContext;
  /** The tree's observers (fed by the session's projection) and in-path interceptors (pulled per op). */
  readonly targets: DeclarationTargets;
}

/** One render of a compiler's host tree, ready to compile. */
export interface HostRender {
  readonly roots: readonly HostInstance[];
  readonly diagnostics: readonly ReconcileDiagnostic[];
  readonly iterations: number;
  /** Runs after the render compiled without throwing. */
  readonly commit?: () => void;
}

export interface BaseCompilerHarnessOptions extends Pick<
  BaseHarnessOptions,
  "inheritedInterceptors" | "interceptorParent"
> {
  readonly registry?: ContributorRegistry;
  /** Keyed by `FormatterRef.id`. Defaults to the built-in markdown / xml / text set. */
  readonly formatters?: ReadonlyMap<string, DefinedFormatter>;
  /** The formatter an entry that pins none renders with. Defaults to markdown. */
  readonly defaultFormatterId?: string;
}

export abstract class BaseCompilerHarness<M extends CompilerMount>
  extends BaseHarness<"compiler">
  implements CompilerProtocol, LifecycleProjectionTarget, TreeInterceptionSource
{
  private readonly mounts = new Map<string, M>();
  private readonly registry: ContributorRegistry;
  private readonly formatters: ReadonlyMap<string, DefinedFormatter>;
  private readonly defaultFormatterId: string;
  private readonly defaultFormatterRef: FormatterRef;

  constructor(
    scopeId: string,
    journal: OperationJournal,
    bus: EventBus,
    inbox: MessageInbox,
    options: BaseCompilerHarnessOptions = {},
  ) {
    super("compiler", scopeId, journal, bus, inbox, {
      ...omitUndefined({
        inheritedInterceptors: options.inheritedInterceptors,
        interceptorParent: options.interceptorParent,
      }),
    });
    this.registry = options.registry ?? createBuiltInRegistry();
    this.formatters = options.formatters ?? builtInFormatters();
    this.defaultFormatterId = options.defaultFormatterId ?? markdownFormatter.__identity.id;
    const registeredDefault = this.formatters.get(this.defaultFormatterId);
    this.defaultFormatterRef =
      registeredDefault !== undefined ? refOf(registeredDefault) : { id: this.defaultFormatterId };
  }

  protected abstract createMount(mount: CompilerMount, input: MountInput, ctx: AgentContext): M;
  /** `startPass` begins a render attempt and returns its context; the last attempt started is the one that commits. */
  protected abstract renderHost(
    state: M,
    startPass: () => AgentContext,
    input: RenderTreeInput,
  ): Promise<HostRender>;
  /** `startPass` gives a render outside `renderTree` a pass that never commits. */
  protected abstract replaceRoot(state: M, root: unknown, startPass: () => AgentContext): void;
  protected abstract release(state: M): void;
  /**
   * The host tree `createMount` committed, for a host that renders at mount.
   * `undefined` for one that renders only on `renderTree`: the mount then
   * reports nothing declared and not settled, and the session's first
   * out-of-tick compile binds what the tree declares.
   */
  protected mountedRoots(_state: M): readonly HostInstance[] | undefined {
    return undefined;
  }

  registerContributor(contributor: Contributor): void {
    this.registry.register(contributor);
  }

  mount(input: MountInput): Promise<MountResult> {
    // Hand-built (ADR 51 §1.2): the input carries a live root and the bridges.
    // A per-call opId: a mount is process state, so a journaled terminal must
    // never stand in for it (ADR 109).
    const op: Operation<MountInput, MountResult> = {
      opId: input.opId ?? `compiler:mount:${input.mountId}:${generateId()}`,
      surface: "compiler",
      name: "compiler:command:mount",
      scope: {
        sessionId: input.sessionId,
        executionId: input.executionId,
      },
      input,
    };
    return runHarnessProtocol(
      this.runOperation(op, (i) =>
        Effect.tryPromise({
          try: async () => this.mountBody(i),
          catch: (e: unknown) => e,
        }),
      ),
    );
  }

  rerender(input: RerenderInput): Promise<void> {
    return runHarnessProtocol(
      Effect.suspend(() => {
        const state = this.tryMountState(input.mountId);
        if (!state) return Effect.fail(new NotMounted({ mountId: input.mountId }));
        const op: Operation<RerenderInput, void> = {
          opId: input.opId ?? `compiler:rerender:${input.mountId}:${generateId()}`,
          surface: "compiler",
          name: "compiler:command:rerender",
          scope: { sessionId: state.bridges.session.id },
          input,
        };
        return this.runOperation(op, (i) =>
          Effect.try({
            try: () =>
              this.replaceRoot(state, i.element, () =>
                assembleAgentContext(state.bridges, state.renderContext, createRenderPass()),
              ),
            catch: (e: unknown) => e,
          }),
        );
      }),
    );
  }

  /** The Effect-canonical surface; `renderTree` is its Promise facade. */
  get fx(): CompilerFx {
    return {
      ...super.fx,
      renderTree: (input) => this.renderTreeFx(input),
    };
  }

  renderTree(input: RenderTreeInput): Promise<RenderTreeResult> {
    return runHarnessProtocol(this.renderTreeFx(input));
  }

  renderToString(input: RenderToStringInput): Promise<RenderToStringResult> {
    return runHarnessProtocol(
      Effect.suspend(() => {
        const state = this.tryMountState(input.mountId);
        if (!state) return Effect.fail(new NotMounted({ mountId: input.mountId }));
        const op: Operation<RenderToStringInput, RenderToStringResult> = {
          opId: input.opId ?? `compiler:render-to-string:${input.mountId}:${generateId()}`,
          surface: "compiler",
          name: "compiler:command:render-to-string",
          scope: { sessionId: state.bridges.session.id },
          input,
        };
        return this.runOperation(op, (i) =>
          Effect.tryPromise({
            try: () => this.renderToStringBody(i, state),
            catch: (e: unknown) => e,
          }),
        );
      }),
    );
  }

  async unmount(input: UnmountInput): Promise<void> {
    const state = this.mounts.get(input.mountId);
    if (!state) return;
    try {
      this.release(state);
    } finally {
      state.targets.lifecycle.clear();
      state.targets.interceptors.clear();
      this.mounts.delete(input.mountId);
    }
  }

  protected tryMountState(mountId: string): M | undefined {
    return this.mounts.get(mountId);
  }

  async dispatchLifecycle(input: DispatchLifecycleInput): Promise<void> {
    const state = this.tryMountState(input.mountId);
    if (!state) throw new NotMounted({ mountId: input.mountId });
    await state.targets.lifecycle.dispatch(input.event, input.ctx);
  }

  /** Pulled per operation, so an unmounted tree's registrations never fire. */
  collectTreeInterceptors(
    input: CollectTreeInterceptorsInput,
  ): readonly Middleware<unknown, unknown, unknown>[] {
    return this.tryMountState(input.mountId)?.targets.interceptors.collect(input.command) ?? [];
  }

  // Hand-built ops, not declared commands: renderTree/renderToString resolve
  // their scope per mount and honour a caller opId, and the inbox message
  // types are unprefixed wire types.
  // TODO(adr-51-wave): input-aware command scope + caller-opId passthrough in
  // BaseHarness.command; `compiler:`-prefixed CompilerInboxMessage types in spec.
  protected handleMessage(
    msg: MessageEnvelope,
  ): Effect.Effect<unknown, MessageHandlerError, never> {
    const payload = (msg as MessageEnvelope<CompilerInboxMessage | undefined>).payload;
    if (!payload) return Effect.succeed(undefined);
    switch (payload.type) {
      case "recompile":
        return Effect.tryPromise({
          try: () =>
            this.renderTree({
              mountId: payload.mountId,
              sessionId: "",
            }),
          catch: (cause): MessageHandlerError => new HandlerError({ cause }),
        });
      case "unmount":
        return Effect.tryPromise({
          try: () => this.unmount({ mountId: payload.mountId }),
          catch: (cause): MessageHandlerError => new HandlerError({ cause }),
        });
      case "invalidate":
        return Effect.sync(() => this.invalidate(payload));
      default:
        return Effect.fail(new HandlerError({ cause: new Error("unknown compiler message type") }));
    }
  }

  private mountBody(input: MountInput): MountResult {
    if (this.mounts.has(input.mountId)) return { mountId: input.mountId, settled: true };
    const renderContext = input.renderContext ?? {};
    const mount: CompilerMount = {
      mountId: input.mountId,
      bridges: input.bridges,
      rootScope: createHostScope({
        formatter: input.defaultFormatter ?? this.defaultFormatterRef,
        path: [`mount:${input.mountId}`],
      }),
      renderContext,
      targets: {
        lifecycle: new LifecycleDispatch(),
        interceptors: new CommandInterceptorRegistry(),
        handlerCtx: (operation) => this.handlerCtx(input.mountId, operation, input.ctxProviders),
      },
    };
    const state = this.createMount(
      mount,
      input,
      assembleAgentContext(input.bridges, renderContext),
    );
    this.mounts.set(input.mountId, state);
    return this.mountResult(input.mountId, state);
  }

  /** Declarations off the committed host tree: no second render, no formatter pass. */
  private mountResult(mountId: string, state: M): MountResult {
    const roots = this.mountedRoots(state);
    if (roots === undefined) return { mountId, settled: false };
    const { tree } = collect({ roots, registry: this.registry, rootScope: state.rootScope });
    const data = state.bridges.data;
    const settled = data instanceof InMemoryDataBridge ? data.pending().length === 0 : true;
    return {
      mountId,
      ...(tree.declarations !== undefined ? { declarations: tree.declarations } : {}),
      settled,
    };
  }

  private handlerCtx(
    mountId: string,
    operation: OperationCtx,
    ctxProviders: CtxProviders | undefined,
  ): TreeHandlerCtx {
    const state = this.tryMountState(mountId);
    if (!state) throw new NotMounted({ mountId });
    return assembleHandlerCtx(state.bridges, state.renderContext, operation, ctxProviders);
  }

  private renderTreeFx(
    input: RenderTreeInput,
  ): Effect.Effect<RenderTreeResult, ReconcileErrorChannel | SubstrateError, never> {
    return Effect.suspend(() => {
      const state = this.tryMountState(input.mountId);
      if (!state) return Effect.fail(new NotMounted({ mountId: input.mountId }));
      const op: Operation<RenderTreeInput, RenderTreeResult, ReconcileErrorChannel> = {
        opId: input.opId ?? `compiler:render:${input.mountId}:${generateId()}`,
        surface: "compiler",
        name: "compiler:command:render-tree",
        scope: {
          sessionId: state.bridges.session.id,
          executionId: input.executionId,
        },
        input,
      };
      return this.runOperation(op, (i) =>
        Effect.tryPromise({
          try: () => this.renderTreeBody(i, state),
          catch: (e: unknown): ReconcileErrorChannel =>
            e instanceof ReconcileError
              ? (e as ReconcileErrorChannel)
              : new RenderFailed({ cause: e }),
        }),
      );
    });
  }

  /** @param pinned - Renders every entry, whatever `renderedWith` says (`renderToString({ formatter })`). */
  private async renderTreeBody(
    input: RenderTreeInput,
    state: M,
    pinned?: DefinedFormatter,
  ): Promise<RenderTreeResult> {
    if (input.renderContext !== undefined) state.renderContext = input.renderContext;
    let pass = createRenderPass();
    const rendered = await this.renderHost(
      state,
      () => {
        pass = createRenderPass();
        return assembleAgentContext(state.bridges, state.renderContext, pass);
      },
      input,
    );
    const tree = this.compileHostTree(
      state,
      rendered.roots,
      [...rendered.diagnostics, ...pass.diagnostics],
      pass,
      pinned,
    );
    rendered.commit?.();
    commitRenderPass(state.bridges, pass);
    return {
      tree: tree.tree,
      diagnostics: tree.diagnostics,
      iterations: rendered.iterations,
    };
  }

  /** collect → placement check → formatter pass. */
  protected compileHostTree(
    state: M,
    roots: readonly HostInstance[],
    diagnostics: ReconcileDiagnostic[],
    pass: RenderPass,
    pinned?: DefinedFormatter,
  ): { readonly tree: RenderedTree; readonly diagnostics: readonly ReconcileDiagnostic[] } {
    const collected = collect({
      roots,
      registry: this.registry,
      rootScope: state.rootScope,
    });
    for (const d of collected.diagnostics) {
      diagnostics.push({
        severity: d.severity,
        code: d.code ?? "diagnostic",
        message: d.message,
        ...omitUndefined({
          path: d.path,
          metadata: d.metadata,
        }),
      });
    }
    diagnostics.push(...unplacedContent(state.bridges, collected.placed, pass));
    const tree = applyFormatters(collected.tree, {
      formatters: this.formatters,
      defaultFormatterId: this.defaultFormatterId,
      fallback: state.rootScope.formatters.default,
      diagnostics,
      ...omitUndefined({ pinned }),
    });
    return {
      tree,
      diagnostics,
    };
  }

  private async renderToStringBody(
    input: RenderToStringInput,
    state: M,
  ): Promise<RenderToStringResult> {
    // A caller-named formatter pins the block pass too: a dialect decides how
    // a section reads, so applying it only at serialization would mix dialects.
    const requestedRef = input.formatter ?? state.rootScope.formatters.default;
    const resolved = resolveFormatterFromMap(
      this.formatters,
      requestedRef,
      this.defaultFormatterId,
    );
    const tree = await this.renderTreeBody(
      {
        mountId: input.mountId,
        sessionId: state.bridges.session.id,
        ...omitUndefined({ maxIterations: input.maxIterations }),
      },
      state,
      input.formatter === undefined ? undefined : resolved.formatter,
    );
    const diagnostics =
      resolved.match === "fallback"
        ? [...tree.diagnostics, unresolvedFormatterDiagnostic(requestedRef, resolved.formatter)]
        : tree.diagnostics;
    // The block pass already ran; `formatTree` only flattens and frames.
    const text = formatTree(
      tree.tree,
      resolved.formatter,
      input.formatter === undefined ? { formatters: this.formatters } : {},
    );
    return {
      payload: {
        text,
        mimeType: mimeForFormatter(requestedRef),
      },
      diagnostics,
      iterations: tree.iterations,
    };
  }

  private invalidate(payload: Extract<CompilerInboxMessage, { type: "invalidate" }>): undefined {
    const state = this.mounts.get(payload.mountId);
    if (!state) return;
    for (const key of payload.keys ?? []) state.bridges.data.invalidate(key);
    for (const tag of payload.tags ?? []) state.bridges.data.invalidateTag(tag);
    return undefined;
  }
}
