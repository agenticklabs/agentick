#!/usr/bin/env node
// Drift report for the atlas's curated layer: node tools/atlas/check.mjs [--fix]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  anchorRef,
  extract,
  refIndex,
  refsIn,
  resolveAnchor,
  resolveAtlas,
  resolveRef,
} from "./extract.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const docFile = (name) => path.join(repo, "docs/site/atlas", `${name}.json`);
const docs = Object.fromEntries(
  ["curated", "concepts"].map((name) => [name, JSON.parse(fs.readFileSync(docFile(name), "utf8"))]),
);

const t0 = performance.now();
const { system, sources, symbols } = extract(repo);
const index = refIndex(Object.assign({}, ...Object.values(sources)), symbols);
const extractMs = Math.round(performance.now() - t0);

function insertAfterLine(ref, extra) {
  const entries = Object.entries(ref);
  for (const key of Object.keys(ref)) delete ref[key];
  for (const [key, value] of entries) {
    ref[key] = value;
    if (key === "line") Object.assign(ref, extra);
  }
}

function fix(doc) {
  let changed = 0;
  for (const [, ref] of refsIn(doc, "")) {
    const r = resolveRef(ref, index);
    if (r.status === "unanchored") insertAfterLine(ref, anchorRef(ref, index));
    else if (r.status === "shifted" || r.status === "moved")
      Object.assign(ref, { file: r.file, line: r.line });
    else continue;
    changed++;
  }
  for (const c of Object.values(doc))
    for (const a of c.anchors ?? []) {
      const r = resolveAnchor(a, system.files);
      if (r.status !== "moved") continue;
      a.file = r.file;
      changed++;
    }
  return changed;
}

if (process.argv.includes("--fix"))
  for (const [name, doc] of Object.entries(docs)) {
    const changed = fix(doc);
    if (!changed) continue;
    fs.writeFileSync(docFile(name), JSON.stringify(doc, null, 2) + "\n");
    console.log(`fixed ${changed} references in ${path.relative(repo, docFile(name))}`);
  }

const { drift, ownership } = resolveAtlas(docs, index, system);
const at = (r) => `${r.file}:${r.line ?? ""}`;
const total = Object.values(drift.counts).reduce((a, b) => a + b, 0);
console.log(
  `references: ${total} · ${Object.entries(drift.counts)
    .map(([k, v]) => `${k} ${v}`)
    .join(" · ")}  (extract ${extractMs}ms)`,
);
for (const r of drift.refs.filter((r) => r.status === "moved" || r.status === "lost"))
  console.log(
    `  ${r.status.padEnd(6)} ${r.path}  "${r.where.slice(0, 60)}"\n         was ${at(r.was)}${r.status === "moved" ? ` → now ${at(r)}` : ""}`,
  );
if (drift.counts.shifted || drift.counts.unanchored)
  console.log("  shifted and unanchored references are rewritten by --fix");
const anchorLost = drift.anchors.filter((a) => a.status === "lost");
console.log(`concept anchors: ${drift.anchors.length} not ok`);
for (const a of drift.anchors)
  console.log(`  ${a.status.padEnd(6)} ${a.path}  ${a.symbol}  ${at(a)}`);

const unsupported = (ownership?.edges ?? []).filter((e) => e.evidence?.length === 0);
console.log(`ownership (warnings):`);
for (const e of unsupported)
  console.log(`  no construction evidence for own edge ${e.from} → ${e.to}`);
for (const m of ownership?.unmodeled ?? [])
  console.log(
    `  built in code, missing from the curated graph: ${m.from} → ${m.to} (${m.sites.map(at).join(", ")})`,
  );
for (const u of drift.unknownClasses)
  console.log(`  ownership node ${u.node} names unknown class ${u.name}`);

process.exitCode = drift.counts.lost || anchorLost.length ? 1 : 0;
