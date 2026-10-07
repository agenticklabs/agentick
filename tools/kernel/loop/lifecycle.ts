import { operation, stream } from "../runtime/operation.ts";
import type { Middleware } from "../runtime/procedure.ts";
import {
  jsonSchema,
  StreamFailed,
  type AdapterDelta,
  type LanguageModelInput,
  type ToolResultBlock,
} from "@agentick/spec";
import type { StreamEvent } from "../types/stream.ts";
import type { ExecutionResult, ModelOutput } from "./drive.ts";

export interface DriveInput {
  readonly executionId: string;
}

export interface TickInput {
  readonly tick: number;
}

export interface TickResult {
  readonly output: ModelOutput;
  readonly toolResults: readonly ToolResultBlock[];
  /** A tool call asked or slept: the drive ends here, whatever `stop` says. */
  readonly parked: boolean;
  /** The decision, made by the tick's hooks after it ran; absent means continue. */
  readonly stop?: boolean;
}

const nothing = jsonSchema<null>({ type: "null" });

export const Loop = {
  Drive: operation("loop:drive", {
    surface: "loop",
    input: jsonSchema<DriveInput>({ type: "object", required: ["executionId"] }),
    output: jsonSchema<ExecutionResult>({ type: "object", required: ["executionId", "status"] }),
    boundary: "always",
  }),
  Tick: operation("loop:tick", {
    surface: "loop",
    input: jsonSchema<TickInput>({ type: "object", required: ["tick"] }),
    output: jsonSchema<TickResult>({ type: "object", required: ["output", "toolResults"] }),
    boundary: "child",
  }),
};

export const Model = {
  Generate: operation("model:generate", {
    surface: "model",
    input: jsonSchema<LanguageModelInput>({ type: "object", required: ["messages"] }),
    output: stream(jsonSchema<AdapterDelta>({ type: "object", required: ["type"] })),
    errors: [StreamFailed],
  }),
};

/** The kernel's `Loop.Tick` hook, innermost: stop once a tick ran no tool call. */
export const stopWhenNoToolCalls: Middleware<TickInput, TickResult> = async (input, _ctx, next) => {
  const result = await next(input);
  return { ...result, stop: result.toolResults.length === 0 };
};

export interface ReceiveInput {
  readonly messages: string;
}

export interface Turn {
  readonly executionId: string;
  readonly events: ReadableStream<StreamEvent>;
  readonly result: Promise<ExecutionResult>;
}

export interface AnswerInput {
  readonly executionId: string;
  readonly askId: string;
  readonly action: "accept" | "decline";
  readonly content?: Readonly<Record<string, unknown>>;
}

/** `turn` is present when this answer was the last one pending and started a new drive. */
export interface AnswerOutput {
  readonly turn?: Turn;
}

/** A clock delivery: re-check the execution; `askId` names a linger that ran out. */
export interface WakeInput {
  readonly executionId: string;
  readonly askId?: string;
}

export const Session = {
  Receive: operation("session:receive", {
    surface: "session",
    input: jsonSchema<ReceiveInput>({ type: "object", required: ["messages"] }),
    output: jsonSchema<Turn>({ type: "object", required: ["executionId"] }),
    boundary: "always",
  }),
  Answer: operation("session:answer", {
    surface: "session",
    input: jsonSchema<AnswerInput>({
      type: "object",
      required: ["executionId", "askId", "action"],
    }),
    output: jsonSchema<AnswerOutput>({ type: "object" }),
  }),
  Wake: operation("session:wake", {
    surface: "session",
    input: jsonSchema<WakeInput>({ type: "object", required: ["executionId"] }),
    output: nothing,
  }),
};
