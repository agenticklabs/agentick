import type {
  ToolAnnotations,
  ToolBridge,
  ToolDeclaration,
  ToolExposure,
  ToolHandlerCtx,
  Unsubscribe,
} from "@agentick/spec";
import { generateId, omitUndefined } from "@agentick/utils";

import type { ToolDefinition, ToolDeps } from "./create-tool.js";

/** Per-mount overrides of a definition's defaults. `name` is identity, so it is not one. */
export interface ToolOverrides<TInput = unknown> {
  readonly description?: string;
  readonly exposure?: readonly ToolExposure[];
  readonly requiresConfirmation?: ToolAnnotations["requiresConfirmation"];
  readonly confirmationMessage?:
    | string
    | ((input: TInput, ctx: ToolHandlerCtx) => string | Promise<string>);
  readonly narrate?: boolean;
}

export interface ToolMountSource<TInput, TDeps extends ToolDeps> {
  readonly tool: ToolDefinition<TInput, TDeps>;
  readonly use: TDeps;
  readonly overrides?: ToolOverrides<TInput>;
}

/** One tree position's binding of a tool: its own handler ref, its own `use`. */
export interface ToolMount {
  /** Store the latest source; return the declaration this mount contributes. */
  update<TInput, TDeps extends ToolDeps>(source: ToolMountSource<TInput, TDeps>): ToolDeclaration;
  /** Register this mount's handler on a session bridge. Call once per bridge. */
  attach(bridge: ToolBridge): Unsubscribe;
}

export function mountTool(): ToolMount {
  const mountKey = generateId();
  let current: ToolMountSource<unknown, ToolDeps> | undefined;
  const refFor = (declaration: ToolDeclaration) => `${declaration.name}@${mountKey}`;

  return {
    update(source) {
      current = source as unknown as ToolMountSource<unknown, ToolDeps>;
      const { declaration } = source.tool;
      const bound =
        declaration.handlerRef === undefined
          ? declaration
          : { ...declaration, handlerRef: refFor(declaration) };
      return applyToolOverrides(bound, source.overrides);
    },
    attach(bridge) {
      if (current?.tool.handler === undefined) return () => {};
      const live = () => current!;
      return bridge.register(
        refFor(current.tool.declaration),
        (input, { ctx }) => live().tool.handler!(input, { ctx, use: live().use }),
        { validate: (value) => live().tool.validator!.validate(value) },
      );
    },
  };
}

function applyToolOverrides(
  declaration: ToolDeclaration,
  overrides: ToolOverrides<never> | undefined,
): ToolDeclaration {
  if (overrides === undefined) return declaration;
  const { description, exposure, ...annotationOverrides } = overrides;
  const annotations = omitUndefined({
    ...annotationOverrides,
    confirmationMessage:
      annotationOverrides.confirmationMessage as ToolAnnotations["confirmationMessage"],
  });
  return {
    ...declaration,
    ...omitUndefined({ description, exposure }),
    ...(Object.keys(annotations).length > 0
      ? { annotations: { ...declaration.annotations, ...annotations } }
      : {}),
  };
}
