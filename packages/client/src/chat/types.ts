import type {
  ClientElicitationHandle,
  ClientSendInput,
  ContentBlock,
  CostRollup,
  MessageTimelineEntry,
  OnBusy,
  SendResult,
  SessionHandle,
  ToolPresentation,
  ToolResultInput,
  Unsubscribe,
  UsageStats,
  Cost,
} from "@agentick/spec";
import type { ClientHandle, ProgressState, Snapshottable } from "@agentick/client-core";
import type {
  ClientToolCallHandle,
  ConfirmPolicy,
  Tool,
  ToolConfirmationReply,
} from "@agentick/tool-executor/client";

export interface ChatOptions {
  readonly app?: string;
  readonly sessionId?: string;
  /** Default `"steer"`. */
  readonly onBusy?: OnBusy;
  /** Widen each send's progress fan to its spawn tree (`ClientSendInput.fanIn`). Default false. */
  readonly fanIn?: boolean;
  /** When a batch of changes notifies subscribers. Default `microtask`. */
  readonly schedule?: NotifySchedule;
  /** Which committed entries become messages. Default `defaultInclude`. */
  readonly include?: (entry: MessageTimelineEntry) => boolean;
  /** Messages the first load shows and `loadOlder()` adds. Default 20. */
  readonly pageSize?: number;
}

/** Book `flush` to run later; return its cancel. */
export type NotifySchedule = (flush: () => void) => () => void;

export interface Chat extends ClientHandle, Snapshottable<ChatState> {
  readonly sessionId: string;
  /** Resolves with the handle once the client exists. */
  readonly session: Promise<SessionHandle>;
  send(input: string | ChatSendInput): ChatTurn;
  stop(): Promise<void>;
  /** Reveal `limit` (default `pageSize`) more messages above the oldest shown. A call while a page loads joins it. */
  loadOlder(limit?: number): Promise<void>;
  clearError(): void;
  useTools(tools: readonly Tool[]): Unsubscribe;
  confirm(policy: ConfirmPolicy): Unsubscribe;
  release(): void;
}

export type ChatSendInput = Pick<
  ClientSendInput,
  "props" | "metadata" | "maxTicks" | "onBusy" | "signal" | "fanIn"
> & {
  readonly content: string | readonly ContentBlock[];
};

export interface ChatTurn {
  readonly clientId: string;
  readonly executionId: string | undefined;
  readonly result: Promise<SendResult>;
  stop(): Promise<void>;
}

export interface ChatState {
  readonly sessionId: string;
  readonly messages: readonly ChatMessage[];
  /** The streaming assistant message, when one is: the same object as its entry in `messages`. */
  readonly streaming: ChatMessage | undefined;
  readonly status: ChatStatus;
  readonly error: ChatError | undefined;
  /** Every pending ask, tool confirmations included. */
  readonly asks: readonly ClientElicitationHandle[];
  /** Executions with entries or a live run and no boundary yet. */
  readonly openExecutions: ReadonlySet<string>;
  readonly history: ChatHistory;
}

export interface ChatHistory {
  readonly status: "idle" | "loading" | "live" | "failed";
  /** Every message down to the log's beginning is shown. A failed page never sets it. */
  readonly done: boolean;
  readonly loadingOlder: boolean;
  /** The key that was first when the latest `loadOlder` began: hold it in place to keep the scroll position. */
  readonly anchor: string | undefined;
}

export type ChatStatus =
  | "connecting"
  | "ready"
  | "submitted"
  | "streaming"
  | "awaiting-input"
  | "error";

export interface ChatMessage {
  /** Stable across pending → committed and streaming → committed. */
  readonly key: string;
  readonly role: "user" | "assistant" | "event" | (string & {});
  readonly status: "pending" | "streaming" | "committed" | "dropped";
  readonly parts: readonly ChatPart[];
  /** Text parts joined. */
  readonly text: string;
  readonly executionId: string | undefined;
  readonly clientId: string | undefined;
  /** The committed entries this message folds, in order. A run spans one per tick. */
  readonly entries: readonly MessageTimelineEntry[];
  readonly ts: number | undefined;
  /** Assistant runs only. */
  readonly run: ChatRun | undefined;
}

export interface ChatRun {
  readonly ticks: readonly TurnTick[];
  /** Every call, host dispatches (`via: "dispatch"`, no `tool_use` block) included; internal calls excluded. */
  readonly toolCalls: readonly ToolCallPart[];
  readonly children: readonly SpawnedChild[];
  /** Folded with `foldCost`; the boundary's `cost` once committed. Absent means unpriced, never zero. */
  readonly cost: CostRollup | undefined;
  /** Present once the execution's boundary is on the timeline, or its local stream ended. */
  readonly end: RunEnd | undefined;
}

export interface RunEnd {
  readonly outcome: "succeeded" | "failed" | "vetoed" | "aborted";
  /** Loop stop reason (`max_ticks`, …). */
  readonly stopReason: string | undefined;
  readonly cause:
    | {
        readonly message: string | undefined;
        /** `ProviderRejected`, `ProviderTimeout`, …; absent on a veto. */
        readonly tag: string | undefined;
        /** Provider HTTP status, when the error carried one. */
        readonly status: number | undefined;
      }
    | undefined;
}

/** One model call, merged from `tick-end` and `tick` (or from its committed entry). */
export interface TurnTick {
  /** 1-based. */
  readonly index: number;
  readonly settled: boolean;
  readonly stopReason?: string;
  readonly usage?: UsageStats;
  /** Absent means unpriced, never zero. */
  readonly cost?: Cost;
  readonly model?: { readonly provider?: string; readonly modelId?: string };
  /** Server-measured. */
  readonly durationMs?: number;
}

/** A child execution this run spawned, as the parent's stream reveals it. */
export interface SpawnedChild {
  readonly sessionId: string;
  readonly executionId: string;
  /** The parent tool call whose handler spawned it. Absent for a host-driven spawn. */
  readonly originCallId?: string;
  readonly settled: boolean;
  readonly isError?: boolean;
  /** Under `fanIn`: what the child's running tools report, in first-report order. */
  readonly progress?: readonly ProgressState[];
}

export type ChatPart =
  | {
      readonly type: "text";
      readonly text: string;
    }
  | {
      readonly type: "reasoning";
      readonly text: string;
    }
  | ToolCallPart
  | {
      readonly type: "custom";
      readonly tag: string;
      readonly content: string;
      readonly attrs: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "block";
      readonly block: ContentBlock;
    };

export type ToolCallState =
  | "input-streaming"
  | "pending"
  | "awaiting-approval"
  | "running"
  | "succeeded"
  | "failed"
  | "vetoed"
  | "aborted";

export interface ToolCallPart {
  readonly type: "tool-call";
  readonly callId: string;
  readonly name: string;
  readonly state: ToolCallState;
  readonly via: "model" | "dispatch" | undefined;
  /** Parsed arguments with the narration field removed; `{ raw }` when the JSON never parsed. */
  readonly input: Readonly<Record<string, unknown>> | undefined;
  /** Argument JSON as streamed, until it parses. */
  readonly inputText: string | undefined;
  /** `presentation.narration ?? presentation.summary ?? narration ?? deriveLabel(input)`. */
  readonly label: string | undefined;
  /** The model's `TOOL_NARRATION_FIELD` value from the announced input; present only when the server enabled narration. */
  readonly narration: string | undefined;
  readonly presentation: ToolPresentation | undefined;
  readonly result: ToolCallResult | undefined;
  /** Server-measured. */
  readonly durationMs: number | undefined;
  /** The result's metadata bag, forwarded verbatim (MCP `_meta` arrives under `metadata.mcp.meta`). */
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
  /** Keyed by the call id, folded with `foldProgress`. */
  readonly progress: ProgressState | undefined;
  readonly spawnSessionId: string | undefined;
  readonly children: readonly ToolCallPart[] | undefined;
  readonly approval: ToolApproval | undefined;
  /** A browser-relayed call with no registered handler. */
  readonly respond: ((result: ToolResultInput) => Promise<void>) | undefined;
}

export interface ToolCallResult {
  readonly content: readonly ContentBlock[];
  readonly text: string;
  readonly isError: boolean;
}

export interface ToolApproval {
  readonly message: string | undefined;
  readonly arguments: unknown;
  readonly preview: unknown;
  /** Takes the rest of `ToolConfirmationReply`: `always`, `modifiedArguments`. */
  approve(reply?: Omit<ToolConfirmationReply, "approved">): Promise<void>;
  deny(reason?: string): Promise<void>;
}

export interface ChatError {
  readonly kind: "refused" | "turn" | "history" | "connection";
  readonly message: string;
  readonly executionId: string | undefined;
  /** `refused` only: what the withdrawn message held, for the composer to restore. */
  readonly draft: ChatDraft | undefined;
  readonly cause: unknown;
}

export interface ChatDraft {
  readonly content: readonly ContentBlock[];
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
}

/** An optimistic user message the store holds until its commit arrives. */
export interface PendingMessage {
  readonly clientId: string;
  readonly content: readonly ContentBlock[];
  readonly metadata: Readonly<Record<string, unknown>> | undefined;
  /** Local insertion order, shared with local runs. */
  readonly order: number;
  readonly dropped: boolean;
}

/** What the store holds beside the committed entries. */
export interface ChatOverlay {
  readonly runs?: readonly RunSnapshot[];
  readonly pending?: readonly PendingMessage[];
  readonly asks?: readonly ClientElicitationHandle[];
  /** Browser-relayed calls no registered tool answers. */
  readonly unansweredCalls?: readonly ClientToolCallHandle[];
}

/** One execution as its local stream revealed it. Produced by `createRunFold`. */
export interface RunSnapshot {
  readonly executionId: string | undefined;
  /** Local insertion order, shared with pending messages. */
  readonly order: number;
  /** Parts per tick, in tick order. */
  readonly tickParts: ReadonlyMap<number, readonly ChatPart[]>;
  readonly toolCalls: readonly ToolCallPart[];
  readonly ticks: readonly TurnTick[];
  readonly children: readonly SpawnedChild[];
  readonly settled: boolean;
  /** The stream died with the wire; the execution may still be running. */
  readonly detached: boolean;
  readonly end: RunEnd | undefined;
}

export type SegmentKind = "response" | "internal" | "action" | (string & {});

export interface ChatSegment {
  /** `${message.key}:${index}` */
  readonly key: string;
  readonly kind: SegmentKind;
  readonly parts: readonly ChatPart[];
}

export type GraphPhase = "generating" | "calling" | "settled";

export interface ExecutionGraph {
  readonly executionId: string | undefined;
  readonly phase: GraphPhase;
  readonly ticks: readonly TurnTick[];
  /** The tick in flight, or once settled the last one. */
  readonly currentTick: TurnTick | undefined;
  readonly toolCalls: readonly ToolCallPart[];
  /** The calls that have not reached a terminal. */
  readonly running: readonly ToolCallPart[];
  readonly children: readonly SpawnedChild[];
  /** A display total, never an authority. Absent when no tick was seen. */
  readonly cost: CostRollup | undefined;
  readonly settled: boolean;
}
