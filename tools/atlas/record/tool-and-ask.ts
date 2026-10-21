import { fileURLToPath } from "node:url";

import { z } from "zod";

import {
  createApp,
  createTool,
  system,
  timeline,
  tool,
} from "../../../packages/agentick/src/index.ts";
import { scriptedAdapter } from "../../../packages/agentick/src/testing.ts";
import { LocalEventBus, MemoryJournal } from "../../../packages/runtime/src/index.ts";
import { MemoryTimelineStore } from "../../../packages/timeline/src/index.ts";
import type {
  ElicitationHarness,
  ElicitationSnapshotFrame,
} from "../../../packages/elicitation/src/index.ts";

import { Recorder, excerpt, type TapeMeta, type TapeRow } from "./tape.ts";

const SESSION_ID = "specimen-tool-and-ask";

const DeleteFile = createTool({
  name: "delete_file",
  description: "Delete a file after the person confirms.",
  inputSchema: z.object({ path: z.string() }),
  handler: async ({ path }, { ctx }) => {
    if (!ctx.elicit) throw new Error("this dispatch has no elicitation surface");
    const confirmed = await ctx.elicit.confirm(`Delete ${path}?`);
    return confirmed ? `Deleted ${path}.` : `Kept ${path}.`;
  },
});

export async function recordToolAndAsk(): Promise<{ meta: TapeMeta; rows: TapeRow[] }> {
  const journal = new MemoryJournal({ capacity: 100_000 });
  const bus = new LocalEventBus();
  const store = new MemoryTimelineStore();
  const recorder = new Recorder();
  recorder.attachBus(bus);
  recorder.attachJournal(journal);

  const model = scriptedAdapter(
    [
      {
        text: ["I'll ", "delete ", "that ", "log ", "for you."],
        toolCalls: [{ name: "delete_file", input: { path: "/tmp/old.log" } }],
      },
      { text: ["Done: ", "/tmp/old.log ", "is ", "gone."] },
    ],
    { stream: true },
  );
  const app = await createApp(() => [system("You tidy files."), timeline(), tool(DeleteFile)], {
    model,
    journal,
    bus,
    timeline: { store },
  });
  const session = await app.createSession({ sessionId: SESSION_ID });
  const handle = await session.send({
    messages: [{ role: "user", content: "Please delete /tmp/old.log" }],
  });

  await answerPendingAsk(session.elicitation as ElicitationHarness, async () => {
    const frame = await session.channelSnapshot("elicitation");
    return frame?.payload as ElicitationSnapshotFrame;
  });
  const result = await handle.result;
  if (result.ticks !== 2) throw new Error(`expected 2 ticks, got ${result.ticks}`);

  await recorder.stop();
  const { rows, notes } = await recorder.build(store, SESSION_ID);
  await app.closeApp();
  return {
    meta: {
      scenario: "tool-and-ask",
      source: [
        excerpt(fileURLToPath(import.meta.url), "const app = await createApp("),
        excerpt(fileURLToPath(import.meta.url), "const DeleteFile = createTool({", "});"),
      ],
      description:
        "One session.send. Tick 1: the scripted model streams text and calls delete_file; the handler asks the person (ctx.elicit.confirm); " +
        "the recorder answers through session.elicitation.respond (the inbox reply path a client uses); the tool returns. " +
        "Tick 2: the model streams the final answer; the turn ends with a boundary entry.",
      notes: [
        ...notes,
        "Journal: one MemoryJournal (capacity 100000).",
        "Model: scriptedAdapter from agentick/testing with stream: true, so deltas come from the real streaming path.",
        "The ask: opens at elicitation:command:elicit requested (journal), session:channel:status input_required and session:channel:elicitation (bus); closes at elicitation:command:elicit terminal and the following status 'running'.",
        "Gap: the answer itself travels as an inbox request-response message to the elicitation harness's address; MessageInbox has no observation surface, so that delivery is not a row. Its effect is the elicit terminal row.",
        "Prelude: app:command:create-session and compiler mount precede the execution and carry exec null.",
      ],
    },
    rows,
  };
}

async function answerPendingAsk(
  elicitation: ElicitationHarness,
  snapshot: () => Promise<ElicitationSnapshotFrame>,
): Promise<void> {
  for (let attempt = 0; attempt < 400 && elicitation.pendingCount() === 0; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const request = (await snapshot()).requests[0];
  if (!request) throw new Error("the tool never asked");
  await elicitation.respond({
    correlationId: request.correlationId,
    outcome: "accepted",
    value: true,
  });
}
