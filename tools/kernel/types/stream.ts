// Kernel-native, not a copy: the kernel's stream event union over the verbatim StreamEventBase
// and lifecycle events in spec/extracted.ts.
import type {
  ExecutionEndEvent,
  ExecutionStartEvent,
  ResultStreamEvent,
  StreamEventBase,
  TickStartEvent,
} from "./spec/extracted.ts";
import type { ToolResultBlock } from "./content.ts";

/**
 * Spec has no self-contained declaration for these: `content-delta` and `tool-call` are members of
 * the `AdapterDelta` union, and `TickEndEvent` carries inline `import()` types.
 */
type KernelEvent =
  | { readonly type: "content-delta"; readonly delta: string }
  | {
      readonly type: "tool-call";
      readonly callId: string;
      readonly name: string;
      readonly input: Readonly<Record<string, unknown>>;
    }
  | { readonly type: "tool-dispatch-end"; readonly result: ToolResultBlock }
  | { readonly type: "tick-end"; readonly tickIndex: number; readonly stopReason?: string };

export type StreamEvent =
  | ExecutionStartEvent
  | ExecutionEndEvent
  | TickStartEvent
  | ResultStreamEvent
  | (KernelEvent & StreamEventBase);

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type StreamEventBody = DistributiveOmit<StreamEvent, keyof StreamEventBase>;
