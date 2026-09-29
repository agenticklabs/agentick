/**
 * The function compiler: the root is `(ctx, props) => nodes`, re-run on every
 * `renderTree` with a freshly assembled `ctx`.
 */

import type {
  AgentContext,
  AgentFn,
  CompilerFactory,
  CompilerFactoryDeps,
  MountInput,
} from "@agentick/spec";
import { RenderFailed, UnsupportedRoot } from "@agentick/spec";
import {
  generateId,
  inheritedFrom,
  LocalEventBus,
  LocalInbox,
  MemoryJournal,
} from "@agentick/runtime";

import {
  BaseCompilerHarness,
  type BaseCompilerHarnessOptions,
  type CompilerMount,
  type HostRender,
} from "../harness/base-compiler-harness.js";
import { DeclarationTable } from "../declarations.js";
import { isReactElement, materialize, PositionTable, REACT_ELEMENT_FIX } from "../materialize.js";

export type FunctionCompilerOptions = Omit<
  BaseCompilerHarnessOptions,
  "inheritedInterceptors" | "interceptorParent"
>;

interface FunctionMount extends CompilerMount {
  root: AgentFn;
  readonly props: unknown;
  readonly positions: PositionTable;
  readonly declarations: DeclarationTable;
}

export class FunctionCompilerHarness extends BaseCompilerHarness<FunctionMount> {
  protected createMount(mount: CompilerMount, input: MountInput): FunctionMount {
    return {
      ...mount,
      root: functionRoot(input.mountId, input.element),
      props: input.rootInput ?? {},
      positions: new PositionTable(),
      declarations: new DeclarationTable({
        lifecycle: mount.lifecycle,
        interceptors: mount.commandInterceptors,
      }),
    };
  }

  protected async renderHost(state: FunctionMount, ctx: AgentContext): Promise<HostRender> {
    try {
      const nodes = await state.root(ctx, state.props);
      const { roots, diagnostics, touched, declarations } = materialize(
        nodes,
        ctx,
        state.positions,
        state.rootScope,
        state.mountId,
      );
      return {
        roots,
        diagnostics,
        iterations: 1,
        commit: () => {
          state.positions.commit(touched);
          state.declarations.commit(declarations);
        },
      };
    } catch (cause) {
      throw cause instanceof RenderFailed ? cause : new RenderFailed({ cause });
    }
  }

  protected replaceRoot(state: FunctionMount, root: unknown): void {
    state.root = functionRoot(state.mountId, root);
  }

  protected release(state: FunctionMount): void {
    state.positions.releaseAll();
    state.declarations.releaseAll();
  }
}

function functionRoot(mountId: string, root: unknown): AgentFn {
  if (typeof root !== "function") {
    throw new UnsupportedRoot({
      mountId,
      fix: isReactElement(root)
        ? REACT_ELEMENT_FIX
        : "The function compiler mounts a function, `(ctx) => nodes`.",
    });
  }
  return root as AgentFn;
}

export function functionCompiler(options: FunctionCompilerOptions = {}): CompilerFactory<AgentFn> {
  const factory = (deps?: CompilerFactoryDeps) =>
    new FunctionCompilerHarness(
      deps?.scopeId ?? `function-compiler:${generateId()}`,
      deps?.journal ?? new MemoryJournal(),
      deps?.bus ?? new LocalEventBus(),
      deps?.inbox ?? new LocalInbox(),
      {
        ...options,
        ...inheritedFrom(deps),
      },
    );
  return Object.assign(factory, { compilerFactory: true as const });
}
