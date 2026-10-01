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
| Layers, subsystems, runtime ownership, lifecycles, request paths, findings | `docs/site/atlas/curated.json`, written by hand and by agents, every claim with file:line                            | editing the file; the page reloads it                          |
| Concepts: what agentick is made of, bound to exported symbols              | `docs/site/atlas/concepts.json`, edited in the page or by hand; anchors re-checked against the code on every refresh | the page and Claude both write it                              |
| Notes                                                                      | `docs/site/atlas/notes.json`                                                                                         | the page and Claude both write it                              |
| Package positions you drag                                                 | `docs/site/atlas/layout.json`                                                                                        | the page                                                       |

The page subscribes to `/events` and reloads whatever changed, so edits from Claude or from your editor show up without a refresh.

## Files

- `serve.mjs`: HTTP server (static page, `/data/*`, `/source/<package>.json`, `/api/{notes,layout,concepts}/:id`, `/events`) and the file watchers.
- `extract.mjs`: `extract(repo)` returns the system graph and the source of every production file.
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
