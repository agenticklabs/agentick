import { operation } from "../runtime/operation.ts";
import { fields, predicate } from "../runtime/schema.ts";
import type { ExecutionRecord } from "../stores/index.ts";

export interface ExecutionStartInput {
  readonly executionId: string;
}

export interface TickInput {
  readonly tick: number;
  readonly stopReason: string;
  readonly toolCalls: number;
}

export interface TickDecision {
  readonly stop: boolean;
}

export interface ExecutionEndInput {
  readonly executionId: string;
  readonly status: ExecutionRecord["status"];
  readonly stopReason: string;
}

const nothing = predicate((v): v is null => v === null || v === undefined, "nothing");

export const Execution = {
  Start: operation("execution:start", {
    input: fields<ExecutionStartInput>({ executionId: "string" }),
    output: nothing,
    boundary: "always",
  }),
  Tick: operation("execution:tick", {
    input: fields<TickInput>({ tick: "number", stopReason: "string", toolCalls: "number" }),
    output: fields<TickDecision>({ stop: "boolean" }),
  }),
  End: operation("execution:end", {
    input: fields<ExecutionEndInput>({
      executionId: "string",
      status: "string",
      stopReason: "string",
    }),
    output: nothing,
  }),
};

/** The default stop rule: the model finished without calling a tool. */
export const stopWhenNoToolCalls = async (input: TickInput): Promise<TickDecision> => ({
  stop: input.toolCalls === 0,
});
