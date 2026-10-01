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
