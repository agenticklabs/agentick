import { ToolCtxSlotTakenError } from "@agentick/spec";
import type { ToolHandlerCtxExtensions, Unsubscribe } from "@agentick/spec";

export type ToolCtxProviders = Record<string, () => unknown>;

export function provideToolCtx<K extends keyof ToolHandlerCtxExtensions & string>(
  providers: ToolCtxProviders,
  slot: K,
  resolve: () => ToolHandlerCtxExtensions[K] | undefined,
): Unsubscribe {
  if (Object.hasOwn(providers, slot)) throw new ToolCtxSlotTakenError({ slot });
  providers[slot] = resolve;
  return () => {
    if (providers[slot] === resolve) delete providers[slot];
  };
}
