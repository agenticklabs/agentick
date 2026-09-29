import {
  createTool,
  guardToolDispatch,
  onTickEnd,
  onTickStart,
  onToolEnd,
  system,
  timeline,
  tool,
  type AgentContext,
  type AgentFn,
} from "agentick";
import { defineLanguageModelAdapter } from "@agentick/model";
import type { DispatchInput, LifecycleToolEnd } from "@agentick/spec";

export interface Observed {
  readonly log: string[];
  deletes: number;
}

/** The first call (every other call, with `everyTurn`) asks for `tools`; the rest answer. */
export function toolCallingModel({
  tools = ["delete_account", "submit"],
  everyTurn = false,
}: { readonly tools?: readonly string[]; readonly everyTurn?: boolean } = {}) {
  let calls = 0;
  const asksForTools = () => (everyTurn ? calls % 2 === 0 : calls === 0);
  return {
    ...defineLanguageModelAdapter<{ readonly first: boolean }, never, unknown>({
      provider: "scripted-tools",
      target: {
        kind: "language-model",
        provider: "scripted-tools",
        modelId: "scripted-tools-v1",
        capabilities: {
          supportsTools: true,
          supportsStreaming: false,
        },
      },
      prepareRequest: (input) => input.targetInput,
      send: async () => {
        const first = asksForTools();
        calls++;
        return { first };
      },
      mapChunk: () => [],
      reconstructRaw: () => ({ first: false }),
      normalize: ({ first }) =>
        first
          ? {
              specVersion: "2026-05-08",
              output: [],
              stopReason: "tool_use",
              toolCalls: tools.map((name) => ({
                id: `tc-${name}-${calls}`,
                name,
                input: {},
              })),
            }
          : {
              specVersion: "2026-05-08",
              output: [{ type: "text", text: "done" }],
              stopReason: "end",
            },
    }),
    calls: () => calls,
  };
}

export const observedTools = (observed: Observed) => ({
  submit: createTool({
    name: "submit",
    description: "Submit the answer",
    handler: async () => "Submitted.",
  }),
  deleteAccount: createTool({
    name: "delete_account",
    description: "Delete the account",
    handler: async () => {
      observed.deletes++;
      return "Deleted.";
    },
  }),
});

export const recordToolEnd =
  (observed: Observed, ctx: AgentContext) => (call: LifecycleToolEnd) => {
    observed.log.push(`tool-end:${call.name}:${call.outcome}`);
    if (call.name === "submit" && call.outcome === "succeeded") ctx.loop.stopAfterTick("submitted");
  };

export const unconfirmedDelete = (call: DispatchInput) =>
  call.name === "delete_account" ? ("veto" as const) : ("proceed" as const);

export function functionObserver(observed: Observed): AgentFn {
  const { submit, deleteAccount } = observedTools(observed);
  return (ctx) => [
    system("Answer, then call submit."),
    timeline(),
    tool(submit),
    tool(deleteAccount),
    onTickStart(() => {
      observed.log.push("tick-start");
    }),
    onToolEnd(recordToolEnd(observed, ctx)),
    guardToolDispatch(unconfirmedDelete),
    onTickEnd(() => {
      observed.log.push("tick-end");
    }),
  ];
}
