# Proposals, round 1 (blind)

Five studios answered `RFP.md` without seeing the prototype. Summaries; the full texts are in the session that commissioned them.

| Studio (in the spirit of) | Name          | The world                                                                                                    | The tape                                                                                    | The compiler                                                                                                                  | First build                                                             |
| ------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Apple design              | Exposure      | A projector: light through glass plates (the tree), a lens, a glass core (the model)                         | The floor of the world, a film always running; scrub it to re-pose everything               | Plates fold through a lens into one beam banded context / tools / model; `<Timeline/>` is a window cut in the glass           | Apparatus view playing one recorded `.tape`                             |
| Active Theory / Lusion    | The Reel      | A tape-machine world in WebGL; reels on decks around a gateway tower; providers are suns                     | The ground: "on the tape it survives, in the air it doesn't"; timeline + journal tracks     | A tree of light filaments collapses into a request strip; unplaced content falls as red embers                                | Deck + tape from a recorder; perf budget ≤120 draw calls                |
| Ciechanowski × Victor     | Read Head     | Everything on screen is a render of the tape at the playhead                                                 | Docked at the bottom, three tracks: timeline (ink), journal (fine ink), bus (fading pencil) | A lens shaped like the tree; unplug `<Timeline/>` and the model forgets; what-ifs re-run real agentick against the fake model | Recorder, tape strip, tick escapement, "pull the plug"                  |
| Teenage Engineering       | TK-1          | One instrument: sequencer (tick), letterpress tray (compiler), one orange speaker (model), keys for commands | OP-1 four-track: log, view, ops, checkpoints; "no wire from tool output to the next render" | Tree cards → sorting comb → three bins → one cartridge; reject tray for unplaced                                              | Device level + recorded run; ask for a render-pass observer             |
| Pentagram × Tufte × Beck  | The Timetable | Marey's train chart: harness rows, tape as the x-axis; plus a Beck map of packages                           | The abscissa: x is `seq`; ink is durable, pencil is not; log time / wall time toggle        | The Fold: leader lines from tree nodes to manifest rows; manifests as a filmstrip across ticks                                | Timetable for one recorded specimen; draw non-command crossings as gaps |

## Where all five agree

1. **The tape is the floor, always present.** Durable things are printed on it; ephemeral things (bus, deltas, in-memory harnesses) are light, air or pencil above it. Crash = everything but the tape vanishes.
2. **Motion comes from a recorded run**, not scripts: one trace joining timeline, journal and bus by execution, tick and op. Every studio names it the first build and the biggest risk.
3. **The compiler is a fold**: tree → one request in three bands (context, tools, model). Unplugging `<Timeline/>` shows there is no hidden memory. Unplaced content and discarded render passes are visible.
4. **The model call is the centre**, drawn as rings: hooks, screens, the adapter's six functions, the provider beyond the edge.
5. **Interception has one notation**: use = sleeve/bracket, guard = iris/flap/bar, hook = bead/LED, outer rings = app.
6. **The same signature moments**: pull the plug and re-form from the tape; an ask that survives a disconnect and is there in frame one; a fork as a splice.
7. **Addresses and drive verbs** extending `drive.mjs`; a fixed or clamped camera.

## Where they differ

- 3D world (Exposure, Reel, TK-1) vs. flat notation (Timetable) vs. 2.5D essay (Read Head).
- Read Head alone makes the figures _run the framework_ (what-ifs against the fake model).
- TK-1 alone makes commands _controls you press_.
- Timetable alone proposes _drawing the framework's gaps_ (crossings that are not commands) as findings.

## What the framework would need

- A run recorder (`.tape`): timeline + journal (unbounded for the run) + bus, causally ordered.
- A render-pass observer, and provenance from each IR fragment back to its host node, so the fold is data.

# Round 2: the studios see the prototype

All five read the brief (with "the tape is the floor"), the summaries above, the code and seven screenshots.

## Unanimous

- **Keep:** the bench grammar (the hook test points were called the best idea in the file), `parts.js` per package, size = interface, traced-vs-drawn wires, the label budget, render on demand, captions with file:line, stream spill as light.
- **The tape is a prop, not the floor:** a 19-unit strip among 38 pieces, which disappears when a casing opens.
- **The tape is written by regex over lesson prose:** drawn, not derived. Cells must come from recorded entries; an empty tape stays empty; the tape only grows (no ring).
- **Delete the purple feedback wires:** results drop into the write head, the press reads through the read head, and purple appears at those two contacts only.
- **The bedplate goes.**
- **The tape becomes the full-width ground,** x = `seq`. The machine is a carriage/head block parked at the playhead; scrubbing slides the tape under it.
- **The camera does not orbit:** orthographic, fixed azimuth, the tape always in the lower third, including on the bench (the tray sits on the tape).
- **Take the Timetable's abscissa:** x = `seq`, with a log-time / wall-time toggle (a model call becomes a long blank stretch).
- **Next build: a recorded run driving the tape;** lessons become seq bookmarks.

## Distinct contributions

- **Apple:** the playhead as a sheet of light; the tape in the lower third; the tree as glass plates with `<Timeline/>` as a window down onto the tape.
- **Read Head:** the pane renders the record at the playhead; the rotor as an escapement on the tape (drag to scrub); Marey plumb lines from each record to its producer (gaps fall out); on the bench, the tape filters to the package's records and lights the pins that handled them.
- **TK-1:** supply reel at seq 0, take-up reel is the store (flush = winding on); cells printed like type, length = bytes; the pending ask is a raised tab that survives a crash; commands become keys on pieces; press a key on a recording → splice + re-run on a branch.
- **The Reel:** the tape in one draw call (DataTexture + shader, scrub = a uniform); `pose(seq)` instead of setTimeout choreography; the rotor as the capstan pulling the tape one tick per turn; PMREM environment so materials read; drop EdgesGeometry on non-heroes.
- **Timetable:** Machine and Score are one world at two camera elevations (35° = machine, 90° = Marey chart); the suspension is the stillest moment (no pulsing), with a broken-axis mark; labels in the margins with horizontal leaders; the press sheet in pencil, labelled "illustration", until a render-pass observer exists.

## Contested

- **The letterpress:** keep and push (Reel, Apple implicitly), replace with fragments flowing into bands (Read Head), or keep as pencil "illustration" until real data (Timetable).
- **The rotor:** capstan (Reel), escapement (Read Head), or one revolution per recorded tick (Timetable, TK-1).
