import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";

import type {
  EventBus,
  OperationJournal,
  ProtocolEvent,
  TimelineEntry,
  TimelineStore,
} from "../../../packages/spec/src/index.ts";
import { stubStoreCtx } from "../../../packages/store/src/index.ts";

const runtimeRequire = createRequire(
  new URL("../../../packages/runtime/package.json", import.meta.url),
);
type EffectModule =
  typeof import("../../../packages/runtime/node_modules/effect/dist/dts/index.js");
const { Effect, Fiber, Stream } = (await import(runtimeRequire.resolve("effect"))) as EffectModule;

export type Track = "timeline" | "journal" | "bus";

export interface TapeRow {
  seq: number;
  track: Track;
  t: number;
  exec: string | null;
  tick: number | null;
  op: string | null;
  parentOp: string | null;
  name: string;
  phase: string | null;
  surface: string;
  kind: string;
  text: string | null;
  bytes: number;
  durable: boolean;
  tseq: number | null;
  ask?: true;
  /** For a render, a projection and a normalized reply: what the operation produced, summarised. */
  detail?: unknown;
}

/** Lines of real source the tape's figures quote: the agent and its tools as written. */
export interface SourceExcerpt {
  readonly file: string;
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

export interface TapeMeta {
  readonly scenario: string;
  readonly description: string;
  readonly notes: readonly string[];
  readonly source?: readonly SourceExcerpt[];
}

interface Captured {
  readonly event: ProtocolEvent;
  readonly busIndex: number;
}

/**
 * Taps a run through the framework's own records: every bus it is attached to
 * (in delivery order, the one total order the run has), the journal's live
 * tail (which of those events were made durable), and, after the run, the
 * timeline store's seq-tagged entries.
 */
export class Recorder {
  private readonly busEvents: Captured[] = [];
  private readonly journalEvents: ProtocolEvent[] = [];
  private readonly fibers: Array<ReturnType<typeof Effect.runFork<void, unknown>>> = [];
  private readonly marks: Array<{ label: string; busIndex: number }> = [];

  attachBus(bus: EventBus): void {
    this.fibers.push(
      Effect.runFork(
        Stream.runForEach(bus.subscribe({}), (event) =>
          Effect.sync(() => this.busEvents.push({ event, busIndex: this.busEvents.length })),
        ),
      ),
    );
  }

  attachJournal(journal: OperationJournal): void {
    this.fibers.push(
      Effect.runFork(
        Stream.runForEach(journal.tail({}), (event) =>
          Effect.sync(() => this.journalEvents.push(event)),
        ),
      ),
    );
  }

  /** Names the point between two bus deliveries; build() reports it as the seq of the first row after it. */
  async mark(label: string): Promise<void> {
    await settle();
    this.marks.push({ label, busIndex: this.busEvents.length });
  }

  async stop(): Promise<void> {
    await settle();
    for (const fiber of this.fibers) await Effect.runPromise(Fiber.interrupt(fiber));
  }

  async build(
    store: TimelineStore,
    sessionId: string,
  ): Promise<{ rows: TapeRow[]; notes: string[] }> {
    const notes: string[] = [];
    livePayloads.clear();
    const journalOffset = new Map(this.journalEvents.map((e, i) => [e.id, i]));
    const onBus = new Set(this.busEvents.map((c) => c.event.id));

    const ordered: Array<{ event: ProtocolEvent; track: Track }> = [];
    for (const { event } of this.busEvents) {
      ordered.push({ event, track: journalOffset.has(event.id) ? "journal" : "bus" });
    }
    const journalOnly = this.journalEvents.filter((e) => !onBus.has(e.id));
    for (const event of journalOnly) {
      const offset = journalOffset.get(event.id)!;
      const predecessor = this.journalEvents[offset - 1];
      const at = predecessor ? ordered.findIndex((o) => o.event.id === predecessor.id) + 1 : 0;
      ordered.splice(at, 0, { event, track: "journal" });
    }
    notes.push(
      `${this.journalEvents.length} journal events, ${this.busEvents.length} bus deliveries; ` +
        `${this.journalEvents.length - journalOnly.length} journal events were also published on the bus and appear once, as track "journal"; ` +
        `${journalOnly.length} journal-only events were placed after their journal predecessor.`,
    );
    const inversions = countJournalInversions(ordered, journalOffset);
    notes.push(
      `Order: bus delivery order to one subscriber (publish order). Journal offsets agree with it: ${inversions} inversions.`,
    );

    const tagged = await store.history!(`${sessionId}:timeline`, undefined, stubStoreCtx());
    const placed = placeTimeline(ordered, tagged);
    notes.push(...placed.notes);

    const t0 = Math.min(...placed.items.map((i) => i.timestamp));
    const askState = { status: null as string | null };
    const rows = placed.items.map((item, seq): TapeRow => {
      const row = item.toRow(seq, item.timestamp - t0);
      if (isAskEdge(row, askState)) row.ask = true;
      return row;
    });
    notes.push(
      "Journal: MemoryJournal, the in-memory OperationJournal, tailed live. durable: true records the journaling policy's choice to append the event, not that this journal outlives the process.",
      "Bus: one subscription with an empty query per bus, attached before createApp. Phases 'before' and 'delta' and session channel events are bus-only under the default journaling policy.",
      "t: envelope timestamp (integer ms, wall clock) minus the earliest record's. Timeline rows use the entry's message.ts, which is stamped when the message is built, so it can precede its append op by a millisecond; a boundary entry has no ts and uses its append op's timestamp. Rows are ordered by seq, not t.",
      "tick: parsed from scope.tickId (tick-<exec>-N) on envelopes, metadata.tickIndex on timeline entries. exec: scope.executionId, else payload.executionId (session:channel:status carries it only there).",
      "Timeline rows: name is the entry kind plus role; kind tool_use is an assistant message carrying a tool_use block, tool_result a role 'tool' message, turn_boundary a boundary entry. op is null and parentOp is the append op that wrote the entry.",
      "Deltas: one row per model:command:generate_stream delta envelope, kind = the AdapterDelta type. The adapter's accumulator emits tool-call-end twice per call; both are real envelopes and both are rows.",
    );
    if (livePayloads.size > 0) {
      notes.push(
        `bytes: payloads of ${[...livePayloads].sort().join(", ")} hold live in-process objects (class instances such as harnesses or AbortSignals); each counts as the string "[ClassName]" in their size.`,
      );
    }
    for (const { label, busIndex } of this.marks) {
      const firstAfter = this.busEvents[busIndex]?.event.id;
      const seq = rows.findIndex((row, i) => placed.items[i]!.eventId === firstAfter);
      notes.push(`Mark "${label}": rows from seq ${seq} on were recorded after it.`);
    }
    return { rows, notes };
  }
}

interface Item {
  readonly timestamp: number;
  readonly eventId?: string;
  toRow(seq: number, t: number): TapeRow;
}

function placeTimeline(
  ordered: ReadonlyArray<{ event: ProtocolEvent; track: Track }>,
  tagged: ReadonlyArray<{ seq: number; entry: TimelineEntry }>,
): { items: Item[]; notes: string[] } {
  const notes: string[] = [];
  const appendOf = new Map<string, ProtocolEvent>();
  for (const { event } of ordered) {
    if (event.name !== "timeline:command:append" || event.phase !== "requested") continue;
    for (const entry of (event.payload as { entries?: TimelineEntry[] })?.entries ?? []) {
      appendOf.set(entryKey(entry), event);
    }
  }
  const terminalIndex = (opId: string) =>
    ordered.findIndex((o) => o.event.opId === opId && o.event.phase === "terminal");

  const before = new Map<
    number,
    Array<{ seq: number; entry: TimelineEntry; append: ProtocolEvent }>
  >();
  const unplaced: Array<{ seq: number; entry: TimelineEntry }> = [];
  for (const { seq, entry } of tagged) {
    const append = appendOf.get(entryKey(entry));
    const at = append?.opId ? terminalIndex(append.opId) : -1;
    if (!append || at < 0) {
      unplaced.push({ seq, entry });
      continue;
    }
    before.set(at, [...(before.get(at) ?? []), { seq, entry, append }]);
  }
  notes.push(
    `Timeline rows: ${tagged.length} entries read from the store with their seq; each is placed just before the terminal of the timeline:command:append operation whose payload carries it (matched by message id or boundary executionId), and its parentOp is that append's opId.`,
  );
  if (unplaced.length > 0) {
    notes.push(
      `${unplaced.length} timeline entries had no matching append op and were placed at the end.`,
    );
  }

  const items: Item[] = [];
  ordered.forEach(({ event, track }, index) => {
    for (const { seq, entry, append } of before.get(index) ?? [])
      items.push(timelineItem(seq, entry, append));
    items.push(envelopeItem(event, track));
  });
  for (const { seq, entry } of unplaced) items.push(timelineItem(seq, entry, undefined));
  return { items, notes };
}

function entryKey(entry: TimelineEntry): string {
  if (entry.kind === "message") return `message:${entry.message.id}`;
  return `boundary:${entry.boundary.executionId}:${entry.boundary.outcome}`;
}

function envelopeItem(event: ProtocolEvent, track: Track): Item {
  const payload = event.payload as Record<string, unknown> | undefined;
  const deltaType = typeof payload?.type === "string" ? payload.type : undefined;
  return {
    timestamp: event.timestamp,
    eventId: event.id,
    toRow: (seq, t) => ({
      seq,
      track,
      t,
      exec:
        event.scope?.executionId ??
        (typeof payload?.executionId === "string" ? payload.executionId : null),
      tick: tickOf(event.scope?.tickId),
      op: event.opId ?? null,
      parentOp: event.parentOpId ?? null,
      name: event.name,
      phase: event.phase,
      surface: surfaceOf(event.name),
      kind: event.phase === "delta" && deltaType ? deltaType : event.phase,
      text: clip(envelopeText(event)),
      bytes: byteSize(event.payload, event.name),
      durable: track === "journal",
      tseq: null,
      ...detailOf(event),
    }),
  };
}

function timelineItem(seq: number, entry: TimelineEntry, append: ProtocolEvent | undefined): Item {
  const message = entry.kind === "message" ? entry.message : undefined;
  const metadata = (message?.metadata ?? {}) as { executionId?: string; tickIndex?: number };
  const exec =
    metadata.executionId ?? (entry.kind === "boundary" ? entry.boundary.executionId : null);
  return {
    timestamp: message?.ts ?? append?.timestamp ?? 0,
    toRow: (rowSeq, t) => ({
      seq: rowSeq,
      track: "timeline",
      t,
      exec: exec ?? null,
      tick: metadata.tickIndex ?? tickOf(append?.scope?.tickId),
      op: null,
      parentOp: append?.opId ?? null,
      name: message ? `message:${message.role}` : entry.kind,
      phase: null,
      surface: "timeline",
      kind: timelineKind(entry),
      text: clip(timelineText(entry)),
      bytes: byteSize(entry),
      durable: true,
      tseq: seq,
    }),
  };
}

function timelineKind(entry: TimelineEntry): string {
  if (entry.kind === "boundary") return "turn_boundary";
  const { role, content } = entry.message;
  if (role === "tool") return "tool_result";
  if (role === "assistant" && content.some((b) => b.type === "tool_use")) return "tool_use";
  return role;
}

function timelineText(entry: TimelineEntry): string | null {
  if (entry.kind === "boundary") {
    const { outcome, stopCause } = entry.boundary as {
      outcome: string;
      stopCause?: { kind?: string };
    };
    return stopCause?.kind ? `${outcome} (${stopCause.kind})` : outcome;
  }
  if (entry.kind === "message") return blocksText(entry.message.content);
  return null;
}

function blocksText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts = content.map((block: Record<string, unknown>) => {
    if (block.type === "text") return block.text as string;
    if (block.type === "tool_use") return `${block.name}(${JSON.stringify(block.input)})`;
    if (block.type === "tool_result") return blocksText(block.content);
    return `[${block.type}]`;
  });
  return parts.filter(Boolean).join(" ") || null;
}

function envelopeText(event: ProtocolEvent): string | null {
  const p = event.payload as Record<string, any> | undefined;
  if (event.error) return `${event.error.name}: ${event.error.message}`;
  if (!p) return null;
  const result = p.result as Record<string, any> | undefined;
  switch (event.name) {
    case "session:command:send":
      return event.phase === "requested"
        ? (p.messages ?? []).map((m: { content: unknown }) => blocksText(m.content)).join(" ")
        : (result?.status ?? null);
    case "model:command:generate_stream":
      return deltaText(p);
    case "tool:command:dispatch":
      return event.phase === "requested"
        ? `${p.name}(${JSON.stringify(p.input)})`
        : blocksText(result?.content);
    case "tool:command:confirm":
      return event.phase === "terminal"
        ? `${result?.outcome} (asked: ${result?.asked})`
        : p.declaration?.name;
    case "elicitation:command:elicit":
      return event.phase === "requested"
        ? p.message
        : `${result?.outcome}: ${JSON.stringify(result?.value)}`;
    case "session:channel:elicitation":
      return p.message ?? null;
    case "session:channel:status":
      return p.outcome ? `${p.status} (${p.outcome})` : p.status;
    case "timeline:command:append":
      return event.phase === "requested"
        ? (p.entries ?? []).map((e: TimelineEntry) => timelineKind(e)).join(", ")
        : null;
    default:
      return null;
  }
}

function detailOf(event: ProtocolEvent): { detail?: unknown } {
  const result =
    event.phase === "terminal"
      ? (event.payload as Record<string, any> | undefined)?.result
      : undefined;
  if (!result) return {};
  switch (event.name) {
    case "compiler:command:render-tree": {
      const tree = result.tree ?? {};
      const provenance: unknown[] = tree.provenance?.entries ?? [];
      return {
        detail: {
          entries: (tree.context?.entries ?? []).map((e: Record<string, any>, i: number) => ({
            role: e.role ?? e.kind ?? null,
            id: e.id ?? null,
            from: provenance[i] ?? null,
            text: long(textOf(e.content)),
          })),
          tools: (tree.declarations?.tools ?? []).map((t: { name: string }) => t.name),
          iterations: result.iterations ?? null,
          diagnostics: (result.diagnostics ?? []).length,
        },
      };
    }
    case "model:command:project":
      return {
        detail: {
          messages: (result.messages ?? []).map((m: Record<string, any>) => ({
            role: m.role,
            text: long(textOf(m.content)),
          })),
          tools: (result.tools ?? []).map((t: { name: string }) => t.name),
        },
      };
    case "model:command:normalize":
      return {
        detail: {
          text: long(textOf(result.output)),
          stopReason: result.stopReason ?? null,
          usage: result.usage ?? null,
          model: result.model ? `${result.model.provider}/${result.model.modelId}` : null,
        },
      };
    default:
      return {};
  }
}

/** Every human-readable string in a block tree: text, tool calls, nested content. */
function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join(" ");
  if (!value || typeof value !== "object") return "";
  const block = value as Record<string, unknown>;
  if (block.type === "tool_use") return `${block.name}(${JSON.stringify(block.input)})`;
  return [block.title, block.text, block.content].map(textOf).filter(Boolean).join(" ");
}
const long = (text: string) => (text ? text.slice(0, 400) : null);

/** The lines from the first containing `start` through the first after it starting with `end` (or just that line). */
export function excerpt(file: string, start: string, end?: string): SourceExcerpt {
  const lines = readFileSync(file, "utf8").split("\n");
  const from = lines.findIndex((l) => l.includes(start));
  if (from < 0) throw new Error(`excerpt: "${start}" not found in ${file}`);
  const to = end ? lines.findIndex((l, i) => i >= from && l.startsWith(end)) : from;
  if (to < 0) throw new Error(`excerpt: no line starting "${end}" after "${start}" in ${file}`);
  return {
    file: relative(process.cwd(), file),
    from: from + 1,
    to: to + 1,
    text: lines.slice(from, to + 1).join("\n"),
  };
}

function deltaText(p: Record<string, any>): string | null {
  switch (p.type) {
    case "content-delta":
    case "tool-call-delta":
      return p.delta;
    case "tool-call-start":
      return p.name;
    case "tool-call":
      return `${p.name}(${JSON.stringify(p.input)})`;
    case "content":
      return blocksText([p.content]);
    case "message":
      return blocksText(p.message?.content);
    case "message-end":
      return p.stopReason ?? null;
    default:
      return null;
  }
}

/** True when the row opens or closes a pending ask; `state.status` remembers the last session status seen. */
function isAskEdge(row: TapeRow, state: { status: string | null }): boolean {
  if (row.name === "session:channel:status") {
    const previous = state.status;
    state.status = row.text;
    return row.text === "input_required" || previous === "input_required";
  }
  if (row.name === "session:channel:elicitation") return true;
  return (
    row.name === "elicitation:command:elicit" &&
    (row.phase === "requested" || row.phase === "terminal")
  );
}

function countJournalInversions(
  ordered: ReadonlyArray<{ event: ProtocolEvent }>,
  journalOffset: ReadonlyMap<string, number>,
): number {
  let last = -1;
  let inversions = 0;
  for (const { event } of ordered) {
    const offset = journalOffset.get(event.id);
    if (offset === undefined) continue;
    if (offset < last) inversions++;
    last = Math.max(last, offset);
  }
  return inversions;
}

const tickOf = (tickId: string | undefined) => {
  const match = tickId?.match(/-(\d+)$/);
  return match ? Number(match[1]) : null;
};
const surfaceOf = (name: string) => name.split(":")[0]!;
const clip = (text: string | null | undefined) => (text ? text.slice(0, 120) : null);
export const livePayloads = new Set<string>();

/** Some payloads carry live in-process objects (harnesses, signals); each such instance counts as the string "[ClassName]". */
function byteSize(value: unknown, name = ""): number {
  if (value === undefined) return 0;
  const json = JSON.stringify(value, (_key, child: unknown) => {
    if (typeof child !== "object" || child === null || Array.isArray(child)) return child;
    const proto = Object.getPrototypeOf(child);
    if (proto === Object.prototype || proto === null) return child;
    livePayloads.add(name);
    return `[${proto.constructor?.name ?? "object"}]`;
  });
  return json === undefined ? 0 : Buffer.byteLength(json);
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

export function writeTape(path: string, meta: TapeMeta, rows: readonly TapeRow[]): void {
  const header = {
    type: "meta",
    scenario: meta.scenario,
    description: meta.description,
    agentickCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    recordedAt: new Date().toISOString(),
    notes: meta.notes,
    ...(meta.source ? { source: meta.source } : {}),
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [header, ...rows].map((line) => JSON.stringify(line)).join("\n") + "\n");
}
