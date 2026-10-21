# System Atlas

A zoomable map of the agentick source, served locally. Nothing leaves your machine.

```bash
node tools/atlas/serve.mjs                    # http://localhost:4747
node tools/atlas/serve.mjs --editor cursor    # vscode (default) · cursor · zed · webstorm · idea
```

## What it shows

| Zoom     | You see                                                                 |
| -------- | ----------------------------------------------------------------------- |
| Overview | Layer bands; packages sized by code, tinted by Effect↔Promise crossings |
| Packages | Each package's files, with imports, harness classes, slots, commands    |
| Files    | Classes, commands, exports, crossings and TODOs per file                |
| Source   | The code inline, with folding; a line number opens it in your editor    |

Overlays: dependencies (dependencies pointing up a layer are drawn red), the runtime ownership graph, crossings heat, uncommitted files, notes. Request paths play step by step from the toolbar.

## Where the data comes from

| Data                                                                       | Source                                                                                                               | Kept current by                                                |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Packages, files, symbols, commands, slots, wire methods, crossings, TODOs  | `extract.mjs`, parsing `packages/*/src` with the TypeScript 5 parser                                                 | the server, on every saved `.ts`/`.tsx` under `packages/*/src` |
| Command calls, constructions, cleanup registrations                        | `extract.mjs`, from literal names and identifiers only (below)                                                       | the server, same as above                                      |
| Layers, subsystems, runtime ownership, lifecycles, request paths, findings | `docs/site/atlas/curated.json`, written by hand and by agents, every claim with file:line                            | editing the file; the page reloads it                          |
| Concepts: what agentick is made of, bound to exported symbols              | `docs/site/atlas/concepts.json`, edited in the page or by hand; anchors re-checked against the code on every refresh | the page and Claude both write it                              |
| Notes                                                                      | `docs/site/atlas/notes.json`                                                                                         | the page and Claude both write it                              |
| Package positions you drag                                                 | `docs/site/atlas/layout.json`                                                                                        | the page                                                       |

## Mechanical facts

| Fact                                              | Rule                                                                                                                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command calls (`system.commandCalls`)             | `commandEffect("x:y", …)` with a literal name. A command calls it when its declaration reaches the site directly or through `this.member` references in the same class. |
| Constructions (`system.constructions`)            | `new C(` for a repo class (errors excluded), and calls to a uniquely named free function that constructs `C`, transitively.                                             |
| Cleanup registrations (`system.cleanups`)         | `….onClose(` and `owner.defer(`, attributed to the enclosing class or top-level function.                                                                               |
| Ownership evidence (`ownership.edges[].evidence`) | an `own` edge is backed when a class of its `from` node (or an ancestor) constructs a class of its `to` node. Nodes name their classes in `classes`.                    |

Calls through `.fx.<action>` or a variable command name are not counted: the receiver's surface is not known without type checking.

## Drift

Every curated reference (`{file, line}` anywhere in `curated.json`, and `relations[].ref` in `concepts.json`) carries the line's whitespace-normalized `text` and its innermost enclosing `symbol`. A line with fewer than 8 non-space characters, or one that occurs more than 3 times in its file, also carries `offset` from the symbol's first line and is found through the symbol only.

The server resolves every reference after each extract and serves `/data/curated.json` with current locations inline, so flows, findings, ownership and lifecycles follow the code without edits to the file:

| Status       | Meaning                                                      |
| ------------ | ------------------------------------------------------------ |
| `ok`         | the text is on the curated line                              |
| `shifted`    | same file, another line (nearest match, same symbol first)   |
| `moved`      | another file (same package first)                            |
| `lost`       | the text is nowhere; the page shows it in red                |
| `unanchored` | no `text` yet (a reference written by hand); `--fix` adds it |

The Findings tab opens with the drift report: lost and moved references with where they are used, concept anchors that moved or vanished, and ownership edges without construction evidence or constructions missing from the curated graph.

```bash
node tools/atlas/check.mjs         # report; exits 1 when a reference or concept anchor is lost
node tools/atlas/check.mjs --fix   # rewrite shifted/moved lines and files, anchor new references
node --test tools/atlas/__tests__/*.test.mjs
```

The page subscribes to `/events` and reloads whatever changed, so edits from Claude or from your editor show up without a refresh.

## Files

- `serve.mjs`: HTTP server (static page, `/data/*`, `/source/<package>.json`, `/api/{notes,layout,concepts}/:id`, `/events`) and the file watchers.
- `extract.mjs`: `extract(repo)` returns the system graph, the source of every production file and its symbols; `refIndex`, `resolveRef`, `anchorRef` and `resolveAtlas` resolve curated references.
- `check.mjs`: the drift report and `--fix`.
- `index.html`: the page (Canvas2D map, HTML code windows, side panel).

Fonts and highlight.js load from Google Fonts and cdnjs; everything else is served from this folder.

## Complexity

`extract.mjs` measures every function, method, arrow and accessor on its own (nested functions are measured separately):

| Measure                | Counts                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cyclomatic (`cc`)      | 1 + each `if`, `?:`, loop, `case`, `catch`, `&&`, `\|\|`, `??` (and their assignment forms), as ESLint's `complexity` rule does                  |
| Cognitive (`cog`)      | SonarSource's rules: branches and loops cost 1 plus their nesting depth; `else if` and `else` cost 1; each run of like logical operators costs 1 |
| Nesting (`nest`)       | deepest nested branch or loop                                                                                                                    |
| Effect branches (`fx`) | calls to the combinators below; each adds 1 to `cc` and 1 + nesting to `cog`                                                                     |

Effect combinators counted as branches (`EFFECT_BRANCHES` in `extract.mjs`):

- `Effect`: catchTag, catchTags, catchAll, catchAllCause, catchAllDefect, catchIf, catchSome, catchSomeCause, orElse, orElseFail, orElseSucceed, if, when, whenEffect, unless, unlessEffect, match, matchEffect, matchCause, matchCauseEffect, filterOrFail, filterOrElse, filterOrDie
- `Option`: match, getOrElse, orElse, filter · `Either`: match, getOrElse, orElse · `Exit`: match, matchEffect · `Cause`: match
- `Match`: when, whenOr, whenAnd, tag, tags, not, orElse · `Stream`: catchTag, catchAll, catchAllCause, orElse, when, filter

Only calls written as `Namespace.name(...)` are recognized, so a combinator imported by bare name is not counted. Functions with `cc ≥ 3`, `cog ≥ 5` or 40+ lines are listed per file; the file and package totals cover every function.

## Shared view

The page reports what it shows to the server (zoom level, selection, open request path and step, visible concepts, packages, files and code windows, any caption), and follows commands sent to `/api/drive`. Claude uses both from the terminal:

```bash
node tools/atlas/drive.mjs view                                   # what the page shows right now
node tools/atlas/drive.mjs show packages/session/src/harness.ts:3699 --caption "Execution starts here"
node tools/atlas/drive.mjs highlight tool-executor tool concept:tools --caption "Five admission points"
node tools/atlas/drive.mjs path send-tick 6                       # open a request path at a step
node tools/atlas/drive.mjs caption "text" · tab hot · home · fit · clear
```

Targets are a package (`session` or `@agentick/session`), a file with an optional line (`packages/…/x.ts:120`), `concept:<id>` or `rt:<id>`. Any pan, click or Escape on the page takes over from a command.

## The machine

`http://localhost:4747/machine` shows one session as a machine in an orthographic isometric view. Each package is a piece: its shape says what it does, its footprint is its code size and its height is its complexity. Pipes and wires show how the pieces connect, including the channels out to the person (send, stream, ask).

- Click a piece to read its overview, pinout (commands, harnesses, wire methods, slots), states (its curated lifecycle as a dial) and code. Double-click, or press E, to open it: the casing lifts and its files, or its curated internals, lay out with links into the editor.
- Lessons play the curated flows: a packet moves from piece to piece, each step with its code line. In "Ask the person and wait" the rotor latches while the ask is out.
- Lenses colour by layer, by app/substrate/outside (what an agent author builds in the compiler, the engine, what is configured beyond the tree) or by complexity.
- Pieces are declared per package in `machine/parts.js` (shape, position or mount, role, lens, lifecycle). Packages without one wait in the parts bin behind the machine.
- `drive.mjs show|highlight|path|caption` works here too, plus `explode <package>` sent to `/api/drive`.
