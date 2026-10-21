# Review: the test stand (in the spirit of SpaceX's Raptor team)

Commissioned Oct 21 after round 3, with Ryan's direction: monochrome, fluid, futuristic isometric; one world at finer granularity; and a tool for iterating agentick's own design, the way Raptor 1 became Raptor 3.

## Their read

- **The recorder is the best thing built so far:** real telemetry, three tracks, causally ordered, with honest notes.
- **The page is still a poster.** The machine doesn't change when the data does.
- **The numbers are hidden.** `tool-and-ask` has 133 records, and 5 are conversation. Each durable entry costs about 6 ops and 26 records, and each tick about 16 ops. "That ratio is the Raptor-1 plumbing."
- **It lies by omission:**
  - the journal is drawn in ink but is in-memory;
  - the shared-journal failure reads as a short normal run;
  - unterminated ops look like any other op;
  - the ask's answer leaves no record, and nothing marks that gap.

## Where they would take it

- **A spec sheet per recording,** computed from the tape:
  - part count and interface count;
  - crossings, split into command and non-command, with non-command counted as defects;
  - ops per tick, and records per durable entry;
  - durable stores touched;
  - opId schemes in use;
  - a recovery verdict per crash point.
- **A generation = a commit plus the same scenario suite.** Stored as `generations/<sha>/<scenario>.tape.jsonl` plus `sheet.json`.
- **A lineup view, like the Raptor photo:**
  - generations side by side, sized by interface count, each with its spec sheet beneath;
  - diff mode: deleted parts as ghosts, new parts lit;
  - a sparkline per metric;
  - a wireframe "proposed" column made by transforming a tape (for example, deleting the `before` phase), labelled as an estimate.

## The world

- **Drop the separate circuit board.** Opening a piece raises resolution in the same world.
- **Look:** monochrome slabs (three flat tones, no metal or shadows). The tape is the only textured surface. Cyan means active; red-orange means broken. Solid is durable; a hairline outline is ephemeral.
- **Three states per slab:**
  - closed;
  - sectioned: sub-slabs per op handler rise, with glyphs for interceptor rings, the collect funnel, fragment cards and pending request/response;
  - line level: a source sheet lies on the floor.
- **Auto-explode:** the slab owning the record at the playhead sections, and its parent op's slab opens one level less, so the causal chain is a staircase.
- **Motion:** a cyan pulse per op from caller to handler. A terminal lands as a cell on the tape. Deltas are motes. Scrubbing is `pose(seq)`; on release the slabs ease closed.

## Failure modes

- **Processes are bands on the tape;** a crash is the band's hard edge.
- **Marked in red:**
  - dangling ops: brackets open into the cut;
  - replayed terminals: a thread across the crash line to the reused cell, which is the opId bug made visible;
  - dropped duplicate appends: struck through;
  - unrecorded handoffs: gaps.
- **Scenarios to record next:**
  1. a crash at every record (a sweep of recovery verdicts);
  2. a crash while an ask is pending;
  3. two concurrent resumes;
  4. a reconnect mid-stream;
  5. a guard veto and a denied confirm;
  6. a task that outlives its harness;
  7. a durable journal.

## The algorithm, applied to agentick (their claims; to be checked against the ADRs before acting)

- **Requirements they would question:**
  1. That every op is idempotent by opId. In-memory ops such as mount must re-run.
  2. That a stable opId is also a unique instance id. Split it into a key plus an attempt or epoch, as Temporal does with workflow and run ids.
  3. That journal and timeline are separate durable logs: every entry is written twice, and the session store makes a third store.
- **Parts they would delete:**
  1. The `before` phase, which is about 24% of records.
  2. The per-model-call op chain (resolve, project, generate_stream, provider-request, normalize), folded into one op with spans.
  3. Duplicate reply and admission paths.
- **Raptor-3 integration:** one append-only ledger of conversation facts and effect receipts, keyed by (execution, step, attempt). Resume is a fold over it, and process memory is never journaled. That points at `@agentick/ledger`.

## Next build (theirs)

`sheet(tape) → metrics` and the lineup, from tapes only:

- the three existing scenarios on two or three commits;
- monochrome slab stacks with red failure marks;
- one wireframe "delete `before`" column.

Sectioning and auto-explode come after.
