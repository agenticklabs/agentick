import { z } from "zod";
import {
  createTool,
  decisions,
  guardToolDispatch,
  system,
  timeline,
  tool,
  type AgentFn,
  type GuardFn,
} from "agentick";
import { scriptedAdapter, scriptedDecisions } from "agentick/testing";
import type { DispatchInput, DispatchResult } from "@agentick/spec";

const fraud = decisions.noul("Is this refund request fraudulent?");

const refundInput = z.object({
  orderId: z.string(),
  amount: z.number(),
});

export const IssueRefund = createTool({
  name: "issue_refund",
  description: "Refund an order",
  inputSchema: refundInput,
  handler: async ({ orderId, amount }) => `Refunded $${amount} on ${orderId}.`,
});

export const IssueCheckedRefund = createTool({
  name: "issue_refund",
  description: "Refund an order",
  inputSchema: refundInput,
  handler: async ({ orderId, amount }, { ctx }) => {
    const { answers } = await ctx.decisions!.decide({
      state: { orderId, amount },
      questions: { fraud },
    });
    if (answers.fraud.probability > 0.8) {
      return `Held for review: P(fraud) = ${answers.fraud.probability}.`;
    }
    return `Refunded $${amount} on ${orderId}.`;
  },
});

export const fraudGuard: GuardFn<DispatchInput, DispatchResult> = async (call, ctx) => {
  if (call.name !== "issue_refund") return "proceed";
  const { answers } = await ctx.decisions!.decide({
    state: JSON.stringify(call.input),
    questions: { fraud },
  });
  const risk = answers.fraud.probability;
  return risk > 0.8 ? { kind: "veto", reason: `P(fraud) = ${risk}; route to a human.` } : "proceed";
};

export const refundInstructions = "You handle refunds.";

export const fraudModel = () =>
  scriptedDecisions({
    fraud: (refund: { readonly amount: number } | string) => {
      const { amount } = typeof refund === "string" ? JSON.parse(refund) : refund;
      return { probability: amount > 1000 ? 0.94 : 0.02 };
    },
  });

export const refundingModel = (amount: number) =>
  scriptedAdapter([
    {
      toolCalls: [
        {
          name: "issue_refund",
          input: {
            orderId: "A-1042",
            amount,
          },
        },
      ],
    },
    "Done.",
  ]);

export const functionCheckedRefunds: AgentFn = () => [
  system(refundInstructions),
  timeline(),
  tool(IssueCheckedRefund),
];

export const functionGuardedRefunds: AgentFn = () => [
  system(refundInstructions),
  timeline(),
  tool(IssueRefund),
  guardToolDispatch(fraudGuard),
];
