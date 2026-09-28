/**
 * `CompilerHarness` — the React compiler. The shared pipeline (op plumbing,
 * context assembly, collect, formatting) is `BaseCompilerHarness`; this adds
 * the fiber root, render-until-stable over `useData`, the context providers,
 * error-boundary and Suspense diagnostics, and the tree's lifecycle hooks and
 * interceptors.
 *
 * @see docs/site/specs/render-rule.md §3.4
 * @see docs/proposals/v2/blueprint/21-reconciler-implementation.md
 */

import React, { type ReactNode } from "react";
import type {
  AgentContext,
  CollectTreeInterceptorsInput,
  DispatchLifecycleInput,
  LifecycleProjectionTarget,
  Middleware,
  MountInput,
  ReconcileDiagnostic,
  RenderTreeInput,
  TreeInterceptionSource,
} from "@agentick/spec";
import { NotMounted, RenderFailed, UnsupportedRoot } from "@agentick/spec";
import {
  BaseCompilerHarness,
  builtInToolsProjection,
  CommandInterceptorRegistry,
  createContainer,
  InMemoryDataBridge,
  LifecycleDispatch,
  type BaseCompilerHarnessOptions,
  type CompilerContainer,
  type CompilerMount,
  type DefaultProjection,
  type HostRender,
} from "@agentick/compiler";
import { isThenable } from "@agentick/utils";

import {
  mcpServerInfoDefaultProjection,
  resourcesDefaultProjection,
  timelineDefaultProjection,
} from "./default-projections.js";
import { createCompiler, type FiberRoot, type Compiler } from "../react/compiler.js";
import { AgentContextContext } from "../react/agent-context-context.js";
import { BridgeContext } from "../react/bridge-context.js";
import { LifecycleContext } from "../react/lifecycle-context.js";
import { InterceptorContext } from "../react/interceptor-context.js";

interface ReactMount extends CompilerMount {
  element: ReactNode;
  /** The context the last render was given; a rerender reuses it. */
  ctx: AgentContext;
  readonly container: CompilerContainer;
  readonly compiler: Compiler;
  readonly root: FiberRoot;
  readonly lifecycle: LifecycleDispatch;
  /** The tree's in-path interceptors (ADR 89 §4), pulled per op by the session. */
  readonly commandInterceptors: CommandInterceptorRegistry;
  /** First non-Promise render error of the current iteration. */
  renderError: unknown;
  /** An in-tree error boundary caught an error; consumed when the diagnostic is emitted. */
  errorBoundaryFired: boolean;
  suspenseWarned: boolean;
}

export type CompilerHarnessOptions = BaseCompilerHarnessOptions;

/** Cap on render-until-stable iterations; beyond it a `useData` chain is not settling. */
const DEFAULT_MAX_ITERATIONS = 10;

const EMPTY_INTERCEPTORS: readonly Middleware<unknown, unknown, unknown>[] = Object.freeze([]);

const ERROR_BOUNDARY_ACTIVE: ReconcileDiagnostic = {
  severity: "info",
  code: "error-boundary-active",
  message:
    "An in-tree <ErrorBoundary> caught a render error and rendered its fallback. The fallback content appears in the IR.",
};

export class CompilerHarness
  extends BaseCompilerHarness<ReactMount>
  implements LifecycleProjectionTarget, TreeInterceptionSource
{
  protected createMount(mount: CompilerMount, input: MountInput, ctx: AgentContext): ReactMount {
    const container = createContainer({
      mountId: mount.mountId,
      rootScope: mount.rootScope,
    });
    const state = {
      ...mount,
      element: reactRoot(mount.mountId, input.element, input.rootInput),
      ctx,
      container,
      lifecycle: new LifecycleDispatch(),
      commandInterceptors: new CommandInterceptorRegistry(),
      renderError: null,
      errorBoundaryFired: false,
      suspenseWarned: false,
    } as Omit<ReactMount, "compiler" | "root"> as ReactMount;
    const compiler = createCompiler({
      container,
      idPrefix: mount.mountId,
      onUncaughtError: (err) => {
        // Later errors in the same render are usually cascades of the first.
        if (state.renderError === null) state.renderError = err;
      },
      onCaughtError: () => {
        state.errorBoundaryFired = true;
      },
      onRecoverableError: () => undefined,
    });
    Object.assign(state, {
      compiler,
      root: compiler.createRoot(),
    });
    this.renderOnce(state);
    this.maybeWarnSuspense(state);
    return state;
  }

  protected async renderHost(
    state: ReactMount,
    ctx: AgentContext,
    input: RenderTreeInput,
  ): Promise<HostRender> {
    state.ctx = ctx;
    const maxIterations = input.maxIterations ?? DEFAULT_MAX_ITERATIONS;
    const diagnostics: ReconcileDiagnostic[] = [];
    // Render-until-stable ends when the data bridge has no pending fetch,
    // whether or not React caught the thrown Promise.
    const dataBridge = state.bridges.data;
    const pendingOf = dataBridge instanceof InMemoryDataBridge ? () => dataBridge.pending() : null;

    const reportErrorBoundary = (): void => {
      if (!state.errorBoundaryFired || diagnostics.includes(ERROR_BOUNDARY_ACTIVE)) return;
      diagnostics.push(ERROR_BOUNDARY_ACTIVE);
      state.errorBoundaryFired = false;
    };
    reportErrorBoundary();

    let iterations = 0;
    for (; iterations < maxIterations; iterations++) {
      state.renderError = null;
      this.renderOnce(state);
      reportErrorBoundary();

      const pending = pendingOf?.() ?? null;
      if (state.renderError !== null && (pending === null || pending.length === 0)) {
        throw new RenderFailed({ cause: state.renderError });
      }
      // A data bridge without pending tracking gets a single pass.
      if (pending === null || pending.length === 0) break;

      const settled = Promise.allSettled(pending);
      if (input.awaitTimeoutMs === undefined) {
        await settled;
        continue;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), input.awaitTimeoutMs);
      });
      const outcome = await Promise.race([settled.then(() => "settled" as const), timeout]);
      if (timer !== undefined) clearTimeout(timer);
      if (outcome === "timeout") {
        diagnostics.push({
          severity: "warning",
          code: "await-timeout",
          message: `render-until-stable: useData await exceeded ${input.awaitTimeoutMs}ms; terminating with partial IR`,
        });
        break;
      }
    }

    const hitMax = iterations >= maxIterations;
    if (hitMax) {
      diagnostics.push({
        severity: "warning",
        code: "max-iterations",
        message: `render-until-stable exceeded ${maxIterations} iterations`,
      });
    }
    return {
      roots: state.container.children,
      diagnostics,
      iterations: hitMax ? maxIterations : iterations + 1,
    };
  }

  protected replaceRoot(state: ReactMount, root: unknown): void {
    state.element = reactRoot(state.mountId, root, undefined);
    this.renderOnce(state);
    this.maybeWarnSuspense(state);
  }

  protected release(state: ReactMount): void {
    // Unmounting the tree runs effect cleanups, which release subscriptions.
    try {
      state.compiler.render(null, state.root);
      state.compiler.flushPassiveEffects();
    } catch {
      // best-effort cleanup
    }
    state.lifecycle.clear();
    state.commandInterceptors.clear();
    state.container.children.length = 0;
  }

  // TODO(render-rule-step3): the tree places these; delete with default-projections.ts.
  protected override defaultProjections(state: ReactMount): readonly DefaultProjection[] {
    return [
      builtInToolsProjection,
      timelineDefaultProjection(state.bridges),
      resourcesDefaultProjection(state.bridges),
      mcpServerInfoDefaultProjection(state.bridges),
    ];
  }

  /** `LifecycleProjectionTarget` (ADR 89 §4): route one projected event to this mount's `useOn*` handlers. */
  async dispatchLifecycle(input: DispatchLifecycleInput): Promise<void> {
    const state = this.tryMountState(input.mountId);
    if (!state) throw new NotMounted({ mountId: input.mountId });
    await state.lifecycle.dispatch(input.event);
  }

  /**
   * `TreeInterceptionSource` (ADR 89 §4): the tree's interceptors for one op,
   * pulled per operation, so an unmounted tree's registrations never fire.
   */
  collectTreeInterceptors(
    input: CollectTreeInterceptorsInput,
  ): readonly Middleware<unknown, unknown, unknown>[] {
    const state = this.tryMountState(input.mountId);
    if (!state) return EMPTY_INTERCEPTORS;
    return state.commandInterceptors.collect(input.command);
  }

  /**
   * Render once inside the providers. A render error is caught here rather
   * than via `onUncaughtError`: react-reconciler can fire that during its retry
   * of a thrown `useData` Promise, which would cascade into runaway renders.
   */
  private renderOnce(state: ReactMount): void {
    const wrapped = React.createElement(
      BridgeContext.Provider,
      { value: state.bridges },
      React.createElement(
        LifecycleContext.Provider,
        { value: state.lifecycle },
        React.createElement(
          InterceptorContext.Provider,
          { value: state.commandInterceptors },
          React.createElement(AgentContextContext.Provider, { value: state.ctx }, state.element),
        ),
      ),
    );
    try {
      state.compiler.render(wrapped, state.root);
      // ADR 54 (a): effects registered by this render (lifecycle listeners)
      // must be live before the next tick dispatches.
      state.compiler.flushPassiveEffects();
    } catch (err) {
      if (!isThenable(err) && state.renderError === null) state.renderError = err;
    }
  }

  /**
   * Warn once per mount when the root statically contains a `<Suspense>`: the
   * data bridge is no-Suspense, so a boundary renders its fallback into the IR.
   * Suspense returned by a function component is not seen.
   */
  private maybeWarnSuspense(state: ReactMount): void {
    if (state.suspenseWarned || !elementTreeContainsSuspense(state.element)) return;
    state.suspenseWarned = true;
    console.warn(
      `[@agentick/compiler-react] mount "${state.mountId}" contains a <Suspense> boundary. ` +
        `The DataBridge contract is no-Suspense — useData throws + the render-until-stable ` +
        `loop awaits. A user-placed <Suspense> will render its fallback into the IR. ` +
        `Remove the boundary or accept the fallback in model context.`,
    );
  }
}

/** `rootInput` is partial root props, cloned over the element's own. */
function reactRoot(mountId: string, element: unknown, rootInput: unknown): ReactNode {
  if (typeof element === "function") {
    throw new UnsupportedRoot({
      mountId,
      fix: "The React compiler mounts an element: pass `<Agent />`, not `Agent`. A function root `(ctx) => nodes` needs `agentick`.",
    });
  }
  if (rootInput === undefined) return element as ReactNode;
  if (typeof rootInput !== "object" || rootInput === null) {
    throw new Error(`mount ${mountId}: rootInput must be a props object`);
  }
  if (!React.isValidElement(element)) {
    throw new Error(`mount ${mountId}: rootInput supplied but the root is not a single element`);
  }
  return React.cloneElement(element, rootInput);
}

function elementTreeContainsSuspense(node: unknown): boolean {
  if (node === null || node === undefined || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some(elementTreeContainsSuspense);
  const el = node as { type?: unknown; props?: { children?: unknown } };
  if (el.type === React.Suspense) return true;
  // Function components are opaque here; only intrinsics' and fragments' children are walked.
  return elementTreeContainsSuspense(el.props?.children);
}
