/**
 * `spawn` — delegate a self-contained task to a sub-agent with a FRESH context,
 * returning only its final answer. The sub-agent's tool calls and intermediate
 * steps stay in ITS context, so the parent's stays clean — the offload lever.
 *
 * Reaches the capability through `ctx.delegation` (ADR 66); degrades honestly to
 * a typed error when no delegation bridge is wired.
 */

import { jsonSchema } from "@agentick/spec";
import { defineTool } from "@agentick/tool";

export const SPAWN = "spawn";

export const spawnTool = defineTool({
  name: SPAWN,
  summary: "Delegate a self-contained task to a fresh sub-agent and get back only its result.",
  description: [
    "Delegate a self-contained unit of work to a sub-agent with a fresh context — by default a new instance of you, or a named agent the app provides.",
    "The sub-agent does the work in ITS OWN context (its tool calls never enter yours) and returns only its final answer.",
    "Use this to keep your context clean: research, multi-step lookups, anything that would otherwise fill your history with tool calls.",
    "It cannot see this conversation, so state everything it needs in `task`. Use `fork` instead when it needs what was said here.",
  ].join(" "),
  inputSchema: jsonSchema({
    type: "object",
    properties: {
      task: {
        type: "string",
        description:
          "The self-contained task for the sub-agent. It has no access to this conversation — include all the context and instructions it needs.",
      },
      agent: {
        type: "string",
        description: "A named agent to run instead of a copy of you, when the app offers one.",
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
  annotations: { intent: "action", title: "Delegate" },
  async handler(input, { ctx }) {
    if (ctx.delegation === undefined) {
      return { content: "Delegation is not available in this session.", isError: true };
    }
    const { task, agent, title } = input as {
      readonly task: string;
      readonly agent?: string;
      readonly title?: string;
    };
    const handle = await ctx.delegation.spawn(
      {
        task,
        ...(agent !== undefined ? { agent } : {}),
        ...(title !== undefined ? { title } : {}),
      },
      { originCallId: ctx.toolCallId },
    );
    const result = await handle.result;
    return { content: result.response, structuredContent: result };
  },
});
