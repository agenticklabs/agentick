/**
 * `fork` — delegate a task to a sub-agent that INHERITS this conversation
 * (ADR 100: a worker, internal ∧ inherited). It sees everything said so far
 * and works on beside it; only its final answer comes back.
 */

import { jsonSchema } from "@agentick/spec";
import { createTool } from "@agentick/tool";

export const FORK = "fork";

export const forkTool = createTool({
  name: FORK,
  summary: "Delegate a task to a sub-agent that starts with this conversation's context.",
  description: [
    "Delegate a unit of work to a sub-agent that inherits this conversation as it stands — everything said so far, your settings included — and returns only its final answer.",
    "Its own tool calls never enter your context. Use it when the task depends on what was discussed here; use `spawn` when a clean slate is better.",
  ].join(" "),
  inputSchema: jsonSchema({
    type: "object",
    properties: {
      task: {
        type: "string",
        description: "What the sub-agent should do next, given this conversation.",
      },
      title: {
        type: "string",
        description: "A short label for this delegation (a few words), shown in the session graph.",
      },
    },
    required: ["task"],
    additionalProperties: false,
  }),
  outputSchema: jsonSchema({
    type: "object",
    properties: {
      response: { type: "string", description: "The sub-agent's final answer." },
      sessionId: { type: "string", description: "The sub-agent's session, for the graph." },
    },
    required: ["response", "sessionId"],
    additionalProperties: false,
  }),
  exposure: ["model", "dispatch"],
  annotations: { intent: "action", title: "Delegate with context" },
  async handler(input, { ctx }) {
    if (ctx.delegation === undefined) {
      return { content: "Delegation is not available in this session.", isError: true };
    }
    const { task, title } = input as { readonly task: string; readonly title?: string };
    const handle = await ctx.delegation.fork(
      { task, ...(title !== undefined ? { title } : {}) },
      { originCallId: ctx.toolCallId },
    );
    const result = await handle.result;
    return { content: result.response, structuredContent: result };
  },
});
