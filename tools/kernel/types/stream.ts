import type {
  ExecutionEndEvent,
  ExecutionStartEvent,
  ResultStreamEvent,
  StreamEventBase,
  TickStartEvent,
  ToolResultBlock,
} from "@agentick/spec";
import type { AskRecord } from "../stores/index.ts";

/** Spec's events of these names require fields the kernel does not emit; spec has no `ask` event. */
type KernelEvent =
  | { readonly type: "content-delta"; readonly delta: string }
  | {
      readonly type: "tool-call";
      readonly callId: string;
      readonly name: string;
      readonly input: Readonly<Record<string, unknown>>;
    }
  | { readonly type: "tool-dispatch-end"; readonly result: ToolResultBlock }
  | { readonly type: "ask"; readonly ask: AskRecord }
  | { readonly type: "tick-end"; readonly tickIndex: number; readonly stopReason?: string };

export type StreamEvent =
  | ExecutionStartEvent
  | ExecutionEndEvent
  | TickStartEvent
  | ResultStreamEvent
  | (KernelEvent & StreamEventBase);

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type StreamEventBody = DistributiveOmit<StreamEvent, keyof StreamEventBase>;
