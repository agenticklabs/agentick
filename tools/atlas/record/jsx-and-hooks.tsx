/** @jsxImportSource ../../../packages/agentick/node_modules/react */
import { fileURLToPath } from "node:url";

import { z } from "zod";

import {
  createApp,
  createTool,
  Section,
  System,
  Timeline,
  useOnToolEnd,
  useSessionState,
} from "../../../packages/agentick/src/react.ts";
import { scriptedAdapter } from "../../../packages/agentick/src/testing.ts";
import { LocalEventBus, MemoryJournal } from "../../../packages/runtime/src/index.ts";
import { MemoryTimelineStore } from "../../../packages/timeline/src/index.ts";
import type {
  ElicitationHarness,
  ElicitationSnapshotFrame,
} from "../../../packages/elicitation/src/index.ts";

import { Recorder, excerpt, type TapeMeta, type TapeRow } from "./tape.ts";

const SESSION_ID = "specimen-jsx-and-hooks";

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

function Tidier() {
  const [deleted, setDeleted] = useSessionState("deleted", 0);
  useOnToolEnd((call) => {
    if (call.name === "delete_file" && call.outcome === "succeeded") setDeleted((n) => n + 1);
  });

  return (
    <>
      <System>You tidy files.</System>
      <Section id="tally" title="Session">
        Files deleted this session: {deleted}
      </Section>
      <DeleteFile />
      <Timeline />
    </>
  );
}

export async function recordJsxAndHooks(): Promise<{ meta: TapeMeta; rows: TapeRow[] }> {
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
  const app = await createApp(<Tidier />, { model, journal, bus, timeline: { store } });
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
  const here = fileURLToPath(import.meta.url);
  return {
    meta: {
      scenario: "jsx-and-hooks",
      source: [
        excerpt(here, "function Tidier() {", "}"),
        excerpt(here, "const app = await createApp(<Tidier />"),
        excerpt(here, "const DeleteFile = createTool({", "});"),
      ],
      description:
        "The tool-and-ask task with the agent as a React component (agentick/react). Tick 1: the scripted model streams text and calls delete_file; " +
        "the handler asks the person (ctx.elicit.confirm); the recorder answers through session.elicitation.respond; the tool returns. " +
        "useOnToolEnd bumps a useSessionState counter, so the 'Session' section reads 'Files deleted this session: 1' in tick 2's render where tick 1 read 0. " +
        "Tick 2: the model streams the final answer; the turn ends with a boundary entry.",
      notes: [
        ...notes,
        "Journal: one MemoryJournal (capacity 100000).",
        "Model: scriptedAdapter from agentick/testing with stream: true.",
        "Compiler: createApp from agentick/react defaults reactCompiler(); the root is the element <Tidier />.",
        "Hook: useOnToolEnd fires at the tool dispatch's end and writes the 'deleted' key through useSessionState's setter; tick 2's render reads the stored value, which is the diff between the two render-tree rows.",
        "Why not useState: the compiler's root renders with updateContainerSync (SyncLane) while an update from outside a render resolves to DefaultEventPriority, so a plain setState from an observer stays pending until the scheduler's macrotask; tick 2 runs entirely in microtasks and renders the old value.",
        "Gap: the answer travels as an inbox request-response message to the elicitation harness's address; MessageInbox has no observation surface, so that delivery is not a row. Its effect is the elicit terminal row.",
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
