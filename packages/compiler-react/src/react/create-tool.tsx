import * as React from "react";

import {
  defineTool,
  mountTool,
  type NoDeps,
  type ToolDefinition,
  type ToolDeps,
  type ToolNodeOptions,
  type ToolOverrides,
  type ToolSpec,
} from "@agentick/tool";

import { useToolBridge } from "./hooks/use-tool-bridge.js";

export type ReactToolSpec<TInput = unknown, TDeps extends ToolDeps = NoDeps> = ToolSpec<
  TInput,
  TDeps
> & {
  /** Runs on every render of each mount (hooks allowed); its result reaches the handler as `use`. */
  readonly use?: () => TDeps;
};

/** A component (`<Weather />`, props override per mount) that is also the tool's definition. */
export type ToolComponent<TInput = unknown, TDeps extends ToolDeps = NoDeps> = ((
  props: ToolOverrides<TInput>,
) => React.ReactElement) &
  ToolDefinition<TInput, TDeps>;

const NO_DEPS: NoDeps = {};

function useMountedTool<TInput, TDeps extends ToolDeps>(
  tool: ToolDefinition<TInput, TDeps>,
  use: TDeps,
  overrides?: ToolOverrides<TInput>,
): React.ReactElement {
  const [mount] = React.useState(mountTool);
  const bridge = useToolBridge();
  const declaration = mount.update({ tool, use, ...(overrides ? { overrides } : {}) });
  React.useEffect(() => (bridge ? mount.attach(bridge) : undefined), [bridge, mount]);
  return React.createElement("tool", declaration);
}

export function createTool<TInput = unknown, TDeps extends ToolDeps = NoDeps>(
  spec: ReactToolSpec<TInput, TDeps>,
): ToolComponent<TInput, TDeps> {
  const { use, ...core } = spec;
  const definition = defineTool<TInput, TDeps>(core);
  const Component = (props: ToolOverrides<TInput>) =>
    useMountedTool(definition, use?.() ?? (NO_DEPS as TDeps), props);
  Component.displayName = `Tool(${spec.name})`;
  return Object.assign(Component, definition);
}

/** A definition mounted at this position, the React face of `tool(definition, options)`. */
export type DefinedToolProps<TInput, TDeps extends ToolDeps> = {
  readonly definition: ToolDefinition<TInput, TDeps>;
} & ToolNodeOptions<TInput, TDeps>;

/** An inline tool: the same fields as `createTool`, minus `use` (the handler closes over render values). */
export type InlineToolProps<TInput> = ToolSpec<TInput> & { readonly definition?: never };

export type ToolProps<TInput = unknown, TDeps extends ToolDeps = NoDeps> =
  | InlineToolProps<TInput>
  | DefinedToolProps<TInput, TDeps>;

export function Tool<TInput = unknown, TDeps extends ToolDeps = NoDeps>(
  props: ToolProps<TInput, TDeps>,
): React.ReactElement {
  if (props.definition === undefined) return useMountedTool(defineTool(props), NO_DEPS);
  const { definition, use = NO_DEPS as TDeps, ...overrides } = props;
  return useMountedTool(definition, use, overrides);
}
