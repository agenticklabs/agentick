#!/usr/bin/env node
// Copies spec data types into types/spec/ verbatim. `--check` exits 1 on drift instead of writing.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const KERNEL = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(KERNEL, "../..");
const SOURCE = "packages/spec/src/data";
const TARGET = process.env.SYNC_TYPES_TARGET ?? join(KERNEL, "types/spec");

const WHOLE = ["standard-schema.ts", "content-blocks.ts", "message-source.ts"];

const EXTRACT = [
  { file: "declarations.ts", name: "ToolAnnotations" },
  { file: "declarations.ts", name: "ToolConfirmationPredicate" },
  { file: "execution-result.ts", name: "UsageStats" },
  { file: "execution-result.ts", name: "LanguageModelStopReason" },
  { file: "streaming.ts", name: "StreamEventBase" },
  { file: "streaming.ts", name: "ExecutionStartEvent" },
  { file: "streaming.ts", name: "ExecutionEndEvent" },
  { file: "streaming.ts", name: "TickStartEvent" },
  { file: "streaming.ts", name: "ResultStreamEvent" },
];

/** Spec names the kernel supplies itself, because their spec definitions import Effect. */
const BINDINGS = { ToolHandlerCtx: "../bindings.ts" };

const BUILTINS = new Set([
  "Array",
  "Awaited",
  "Exclude",
  "Extract",
  "NonNullable",
  "Omit",
  "Partial",
  "Pick",
  "Promise",
  "PromiseLike",
  "Readonly",
  "ReadonlyArray",
  "ReadonlyMap",
  "ReadonlySet",
  "Record",
  "Required",
]);

const fail = (message) => {
  console.error(`sync-types: ${message}`);
  process.exit(1);
};

const sourcePath = (file) => join(REPO, SOURCE, file);
const read = (file) => readFileSync(sourcePath(file), "utf8");

function provenance(file) {
  const path = `${SOURCE}/${file}`;
  const commit = execFileSync("git", ["log", "-1", "--format=%h", "--", path], { cwd: REPO })
    .toString()
    .trim();
  const dirty = execFileSync("git", ["status", "--porcelain", "--", path], { cwd: REPO })
    .toString()
    .trim();
  return `${path} @ ${commit}${dirty ? " +uncommitted" : ""}`;
}

function skipQuoted(src, i) {
  const quote = src[i];
  for (i++; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === quote) return i + 1;
  }
  return i;
}

/** Index just past the declaration that starts at `start`: an interface's brace, a type's `;`. */
function declarationEnd(src, start) {
  const isInterface = src.startsWith("export interface", start);
  let depth = 0;
  for (let i = start; i < src.length; ) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "/" && next === "/") i = src.indexOf("\n", i);
    else if (c === "/" && next === "*") i = src.indexOf("*/", i + 2) + 2;
    else if (c === '"' || c === "'" || c === "`") i = skipQuoted(src, i);
    else {
      if ("{([".includes(c)) depth++;
      if ("})]".includes(c) && --depth === 0 && isInterface && c === "}") return i + 1;
      if (c === ";" && depth === 0 && !isInterface) return i + 1;
      i++;
    }
  }
  fail(`unterminated declaration at offset ${start}`);
}

/** Includes the doc comment that ends on the line directly above the declaration. */
function declarationStart(src, start) {
  const before = src.slice(0, start).replace(/\n$/, "");
  if (!before.endsWith("*/")) return start;
  const open = before.lastIndexOf("/**");
  return open === -1 ? start : open;
}

function extract({ file, name }) {
  const src = read(file);
  const match = new RegExp(`^export (interface|type) ${name}\\b`, "m").exec(src);
  if (!match) fail(`${name} not found in ${SOURCE}/${file}`);
  const from = declarationStart(src, match.index);
  const to = declarationEnd(src, match.index);
  const line = src.slice(0, match.index).split("\n").length;
  return { file, name, line, text: src.slice(from, to) };
}

const codeOf = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');

function references(declaration) {
  const code = codeOf(declaration.text);
  if (code.includes("import(")) fail(`${declaration.name} uses an inline import() type`);
  const header = new RegExp(`${declaration.name}\\s*<([^>]*)>`).exec(code);
  const typeParams = new Set(
    header ? [...header[1].matchAll(/\b([A-Z]\w*)\s*(?:extends|=|,|$)/g)].map((m) => m[1]) : [],
  );
  const names = new Set(code.match(/\b[A-Z]\w*\b/g) ?? []);
  return [...names].filter((n) => n !== declaration.name && !BUILTINS.has(n) && !typeParams.has(n));
}

const exportsOf = (src) =>
  new Set(
    [
      ...src.matchAll(/^export (?:declare )?(?:interface|type|class|function|const|enum) (\w+)/gm),
    ].map((m) => m[1]),
  );

function generate() {
  const files = new Map();
  const wholeExports = new Map();
  for (const file of WHOLE) {
    const src = read(file);
    if (/^\s*import\b|^\s*export\b[^;]*\bfrom\s|\bimport\(/m.test(codeOf(src))) {
      fail(`${SOURCE}/${file} now has an import; it can no longer be copied whole`);
    }
    for (const name of exportsOf(src)) wholeExports.set(name, file);
    files.set(
      file,
      `// GENERATED by tools/kernel/scripts/sync-types.mjs from ${provenance(file)}. Do not edit.\n${src}`,
    );
  }

  const declarations = EXTRACT.map(extract);
  const extracted = new Set(declarations.map((d) => d.name));
  const imports = new Map();
  for (const declaration of declarations) {
    for (const name of references(declaration)) {
      if (extracted.has(name)) continue;
      const from = wholeExports.has(name) ? `./${wholeExports.get(name)}` : BINDINGS[name];
      if (!from)
        fail(`${declaration.name} references ${name}: add it to EXTRACT, WHOLE or BINDINGS`);
      imports.set(
        from,
        [...(imports.get(from) ?? []), name].filter((n, i, all) => all.indexOf(n) === i).sort(),
      );
    }
  }
  const sources = [...new Set(declarations.map((d) => d.file))].map(provenance);
  const lines = [
    `// GENERATED by tools/kernel/scripts/sync-types.mjs. Do not edit.`,
    ...sources.map((s) => `// from ${s}`),
    ...[...imports]
      .sort()
      .map(([from, names]) => `import type { ${names.join(", ")} } from "${from}";`),
  ];
  const body = declarations.map((d) => `// ${SOURCE}/${d.file}:${d.line}\n${d.text}\n`);
  files.set("extracted.ts", `${lines.join("\n")}\n\n${body.join("\n")}`);
  return files;
}

const files = generate();
if (process.argv.includes("--check")) {
  const present = existsSync(TARGET) ? readdirSync(TARGET).filter((f) => f.endsWith(".ts")) : [];
  const drift = [
    ...[...files]
      .filter(
        ([name, content]) =>
          !existsSync(join(TARGET, name)) || readFileSync(join(TARGET, name), "utf8") !== content,
      )
      .map(([name]) => name),
    ...present.filter((name) => !files.has(name)),
  ];
  if (drift.length)
    fail(
      `drift in ${relative(KERNEL, TARGET)}: ${drift.join(", ")}; run node scripts/sync-types.mjs`,
    );
  console.log(`sync-types: ${files.size} files match ${SOURCE}`);
} else {
  mkdirSync(TARGET, { recursive: true });
  for (const [name, content] of files) writeFileSync(join(TARGET, name), content);
  console.log(`sync-types: wrote ${[...files.keys()].join(", ")}`);
}
