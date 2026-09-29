# Public repo: maintenance notes

Private notes for `agentick-public` (the docs site and examples). Moved here from the scaffold report when the public repo was cleaned for launch, 2026-09-29.

## Generated from private sources

- `docs/content/status.json` is generated from `docs/site/INVENTORY.md` by `pnpm status` (`docs/scripts/status-from-inventory.ts`; `INVENTORY_PATH` overrides the default `../agentick/docs/site/INVENTORY.md`). CI in the public repo can't regenerate it; the committed JSON is the source there. The generator rewrites internal vocabulary per `GLOSSARY.md`, drops rows with banned words or off-site rows, refuses "Preview", and refuses a Shipped\* row with no caveat.
- `docs/design/tokens.json` → `docs/app/tokens.css` via `pnpm tokens`.

## Build quirks

- Twoslash uses one module-resolution root, `examples/travel-agent`. A Twoslash block whose file imports something travel-agent doesn't depend on, or uses a relative import, fails the build; include such files without `twoslash`.
- A shell that exports `NODE_ENV=development` breaks `next build`; the build script sets `NODE_ENV=production` itself.
- The chat example links `react`, `react-dom` and `@angular/*` to the framework's own copies (`agentick/packages/client-react/node_modules`, `client-angular/node_modules`) to avoid dual-package errors (invalid hook call, NG0203). The drive-a-session example links `@opentelemetry/sdk-*` to `agentick/packages/app/node_modules` for the same reason. These go away with the switch to npm `next`.
- `llms.txt` at the repo root is a hand-copied snapshot of the site's `/llms.txt`; refresh it when pages change.

## Static export

`output: "export"`. `docs/scripts/export-markdown.ts` copies `out/llms.mdx/docs/**/content.md` to `out/docs/<path>.md` and writes `.nojekyll`. Search uses Fumadocs' static index at `/api/search`. Lost against the server build: `Accept: text/markdown` negotiation on `/docs/<path>` (the `.md` URLs and `llms.txt` still work). `NEXT_PUBLIC_BASE_PATH` sets the base path for a project Pages site; the links inside the markdown and `llms.txt` are site-relative and don't carry it.
