import * as React from "react";

import {
  createTool as createCoreTool,
  mountTool,
  type NoDeps,
  type ToolDefinition,
  type ToolDeps,
  type ToolOverrides,
  type ToolProps,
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

/** Given a core definition, returns the React form of that same definition. */
export function createTool<TInput = unknown, TDeps extends ToolDeps = NoDeps>(
  source: ReactToolSpec<TInput, TDeps> | ToolDefinition<TInput, TDeps>,
): ToolComponent<TInput, TDeps> {
  const { definition, use } =
    "declaration" in source
      ? { definition: source, use: undefined }
      : { definition: createCoreTool<TInput, TDeps>(source), use: source.use };
  const Component = (props: ToolOverrides<TInput>) =>
    useMountedTool(definition, use?.() ?? (NO_DEPS as TDeps), props);
  Component.displayName = `Tool(${definition.declaration.name})`;
  return Object.assign(Component, definition);
}

export function Tool<TInput = unknown, TDeps extends ToolDeps = NoDeps>(
  props: ToolProps<TInput, TDeps>,
): React.ReactElement {
  if (props.definition === undefined) return useMountedTool(createCoreTool(props), NO_DEPS);
  const { definition, use = NO_DEPS as TDeps, ...overrides } = props;
  return useMountedTool(definition, use, overrides);
}
