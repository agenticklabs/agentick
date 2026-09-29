import type { AgentDeferred } from "@agentick/spec";
import { deferred, element } from "@agentick/spec";

import {
  createTool,
  type NoDeps,
  type ToolDefinition,
  type ToolDeps,
  type ToolSpec,
} from "./create-tool.js";
import { mountTool, type ToolOverrides } from "./mount-tool.js";

export type ToolNodeOptions<TInput, TDeps extends ToolDeps> = ToolOverrides<TInput> &
  ([keyof TDeps] extends [never] ? { readonly use?: TDeps } : { readonly use: TDeps });

export type ToolNodeArgs<TInput, TDeps extends ToolDeps> = [keyof TDeps] extends [never]
  ? [options?: ToolNodeOptions<TInput, TDeps>]
  : [options: ToolNodeOptions<TInput, TDeps>];

const NO_DEPS: NoDeps = {};

/**
 * Mounts a tool at this position of a function root, keyed by its name: the
 * handler registers after the first render that returns it and releases when
 * a render stops returning it. `use` reaches the handler as `use`, the value
 * from the latest render.
 */
export function tool<TInput, TDeps extends ToolDeps = NoDeps>(
  definition: ToolDefinition<TInput, TDeps>,
  ...[options]: ToolNodeArgs<TInput, TDeps>
): AgentDeferred {
  const { use = NO_DEPS as TDeps, ...overrides } = (options ?? {}) as ToolNodeOptions<
    TInput,
    TDeps
  >;
  const name = definition.declaration.name;
  return deferred(
    `tool(${name})`,
    (ctx, position) => {
      const mount = position.keep(mountTool);
      const declaration = mount.update({
        tool: definition,
        use,
        overrides,
      });
      const bridge = ctx.bridges.tools;
      if (bridge) position.onCommitOnce(() => mount.attach(bridge));
      return element("tool", { ...declaration });
    },
    `tool:${name}`,
  );
}

/** A definition mounted at this position: `tool(definition, options)` as props. */
export type DefinedToolProps<TInput, TDeps extends ToolDeps> = {
  readonly definition: ToolDefinition<TInput, TDeps>;
} & ToolNodeOptions<TInput, TDeps>;

/** An inline tool: the `createTool` fields; the handler closes over render values. */
export type InlineToolProps<TInput> = ToolSpec<TInput> & { readonly definition?: never };

export type ToolProps<TInput = unknown, TDeps extends ToolDeps = NoDeps> =
  | InlineToolProps<TInput>
  | DefinedToolProps<TInput, TDeps>;

/** `tool()` as an agentick JSX component. */
export function Tool<TInput = unknown, TDeps extends ToolDeps = NoDeps>(
  props: ToolProps<TInput, TDeps>,
): AgentDeferred {
  if (props.definition === undefined) return tool(createTool<TInput>(props));
  const { definition, ...options } = props;
  return tool(definition, ...([options] as ToolNodeArgs<TInput, TDeps>));
}
