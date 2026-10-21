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
import { InMemorySessionStore } from "../../../packages/session/src/index.ts";
import { MemoryTimelineStore } from "../../../packages/timeline/src/index.ts";
import { stubStoreCtx } from "../../../packages/store/src/index.ts";

import { Recorder, type TapeMeta, type TapeRow } from "./tape.ts";

const SESSION_ID = "specimen-crash-and-resume";

const ReadNote = createTool({
  name: "read_note",
  description: "Read the person's note.",
  inputSchema: z.object({ id: z.string() }),
  handler: async ({ id }) => `Note ${id}: buy milk.`,
});

const agent = () => [system("You read notes."), timeline(), tool(ReadNote)];

/**
 * Process 1 commits tick 1 (text + read_note + its result), then stalls
 * mid-stream in tick 2 and is abandoned without closing: the crash. Process 2
 * shares the timeline and session stores, gets a fresh bus, and reopens the
 * session through app.resumeSession, whose onInterruptedExecution policy
 * re-drives the turn. `journalSurvives` hands process 2 process 1's journal,
 * whose cached terminals then replay in place of process 2's own operations.
 */
export async function recordCrashAndResume({ journalSurvives = false } = {}): Promise<{
  meta: TapeMeta;
  rows: TapeRow[];
}> {
  const journal = new MemoryJournal({ capacity: 100_000 });
  const timelineStore = new MemoryTimelineStore();
  const sessionStore = new InMemorySessionStore();
  const recorder = new Recorder();
  recorder.attachJournal(journal);

  const firstBus = new LocalEventBus();
  recorder.attachBus(firstBus);
  const first = await createApp(agent, {
    model: scriptedAdapter(
      [
        {
          text: ["Let me ", "read ", "note 7."],
          toolCalls: [{ name: "read_note", input: { id: "7" } }],
        },
        { text: ["Your note ", "says"], holdOpen: true },
      ],
      { stream: true },
    ),
    journal,
    bus: firstBus,
    timeline: { store: timelineStore },
    sessions: { store: sessionStore },
  });
  const session = await first.createSession({ sessionId: SESSION_ID });
  const handle = await session.send({
    messages: [{ role: "user", content: "What does note 7 say?" }],
  });
  void handle.result.catch(() => undefined);
  await until(async () => {
    const record = await sessionStore.get(SESSION_ID, stubStoreCtx());
    const entries = await timelineStore.read(`${SESSION_ID}:timeline`, stubStoreCtx());
    return (
      record?.status === "running" &&
      entries.some((e) => e.kind === "message" && e.message.role === "tool")
    );
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await recorder.mark("crash: process 1 abandoned mid-stream, process 2 starts");

  const secondBus = new LocalEventBus();
  recorder.attachBus(secondBus);
  const secondJournal = journalSurvives ? journal : new MemoryJournal({ capacity: 100_000 });
  if (!journalSurvives) recorder.attachJournal(secondJournal);
  const interrupted: string[] = [];
  const second = await createApp(agent, {
    model: scriptedAdapter([{ text: ["Your note ", "says: ", "buy milk."] }], { stream: true }),
    journal: secondJournal,
    bus: secondBus,
    timeline: { store: timelineStore },
    sessions: { store: sessionStore },
    onInterruptedExecution: ({ executionId }) => {
      interrupted.push(executionId);
      return "resume";
    },
  });
  const resumed = await second.resumeSession(SESSION_ID);
  if (!resumed || interrupted.length !== 1) throw new Error("the session was not resumed");
  const executionId = interrupted[0]!;
  await until(async () => resumed.timeline.executionCursor(executionId)?.boundary !== undefined);
  const boundary = resumed.timeline.executionCursor(executionId)?.boundary;
  if (!journalSurvives && boundary !== "succeeded")
    throw new Error(`the resumed turn ended ${boundary}`);

  await recorder.stop();
  const { rows, notes } = await recorder.build(timelineStore, SESSION_ID);
  await second.closeApp();
  return {
    meta: {
      scenario: journalSurvives ? "crash-and-resume-shared-journal" : "crash-and-resume",
      description:
        "Process 1: one session.send; tick 1 streams text and calls read_note, whose result is committed; tick 2 streams two chunks and stalls. " +
        "The process is abandoned without closing (the crash). Process 2 opens the same timeline and session stores with a fresh bus, app.resumeSession finds the record still 'running' " +
        "with no boundary, and onInterruptedExecution answers 'resume'. " +
        (journalSurvives
          ? "Process 2 also reuses process 1's journal: compiler:command:mount has the deterministic opId compiler:mount:mount:<sessionId>:0, runOperation's lookupTerminal replays process 1's cached terminal instead of mounting, and the re-driven tick fails NotMounted. The turn ends with a failed boundary."
          : "Each process has its own journal, and the turn completes under its original executionId."),
      notes: [
        ...notes,
        "The crash is simulated in-process: process 1's app is never closed and its tick-2 model call is held open, so its in-flight operations stay requested with no terminal in the journal (orphans), exactly what a killed process leaves. Nothing kills the Node process.",
        journalSurvives
          ? "Survives the crash: the MemoryJournal instance (standing in for a durable journal), the MemoryTimelineStore, the InMemorySessionStore. Process 2's loop:command:run-execution and loop:command:tick 'requested' envelopes reuse process 1's opIds; MemoryJournal drops a repeated (opId, phase) append, so those rows are track bus."
          : "Survives the crash: the MemoryTimelineStore and the InMemorySessionStore. Does not survive: process 1's MemoryJournal, bus, inbox and in-memory harnesses; process 2 gets a fresh journal and bus, both tapped. See crash-and-resume-shared-journal for a journal that survives.",
        "Process 1's tick-2 deltas were bus-only and never reached the timeline; they are on the tape as bus rows and absent from the durable tracks, which is the point.",
        "The session record's interruption marks (status, interruptedExecutionId, resumeAttempts) live in the SessionStore, which this recorder does not tape; session:command:persist ops in the journal are their trace.",
        "Ordering and t: as in tool-and-ask (bus delivery order across both buses in sequence; envelope timestamps).",
      ],
    },
    rows,
  };
}

async function until(condition: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the run");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
