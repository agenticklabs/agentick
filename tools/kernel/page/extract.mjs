// Builds the page's data from the tree: nouns from the sources, a run from the fixture drive, specs
// from TLC and vitest. Paths are reported as text; no source is served.
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const KERNEL = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GENERATED = new Set(["node_modules", "specs/states", "page"]);

function sources(dir = KERNEL) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return GENERATED.has(relative(KERNEL, path)) || entry.name === "__tests__"
        ? []
        : sources(path);
    }
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

const files = sources().map((path) => ({
  path: relative(KERNEL, path),
  lines: readFileSync(path, "utf8").split("\n"),
}));

/** The class, interface or const a line sits in: the nearest such declaration above it. */
function enclosing(lines, at) {
  for (let i = at; i >= 0; i--) {
    const m = /^(?:export )?(?:abstract |async )?(?:class|interface|const|function) (\w+)/.exec(
      lines[i],
    );
    if (m) return m[1];
  }
  return undefined;
}

const VERBS = [
  ["child", "tree node → sub-node"],
  ["derive", "record → derived record"],
  ["extend", "chain → extended chain"],
  ["attach", "bus node → attached sub-node"],
  ["scoped", "log → filtered reader"],
  ["use", "owner → owned"],
];

function nouns() {
  const scope = files.find((f) => f.path === "runtime/scope.ts");
  const fields = scope.lines.flatMap((line) => {
    const m = /^ {2}readonly (\w+): (.+);$/.exec(line);
    return m ? [{ name: m[1], type: m[2] }] : [];
  });
  const methods = scope.lines.flatMap((line) => {
    const m = /^ {2}((?:static )?\w+\(.*\)): (\w+) \{$/.exec(line);
    return m ? [`${m[1]}: ${m[2]}`] : [];
  });
  const verbs = VERBS.map(([verb, relationship]) => ({
    verb,
    relationship,
    homes: files.flatMap((f) =>
      f.lines.flatMap((line, i) =>
        new RegExp(`^\\s*(?:readonly\\s+|static\\s+|async\\s+)*${verb}\\s*(?:[(<]|:\\s*\\()`).test(
          line,
        )
          ? [`${enclosing(f.lines, i)} · ${f.path}:${i + 1}`]
          : [],
      ),
    ),
  }));
  const harnesses = files.flatMap((f) =>
    f.lines.flatMap((line, i) => {
      const m = /^export class (\w+) extends (\w*Harness)\b(?: implements ([\w, ]+))?/.exec(line);
      if (!m) return [];
      const ctor = f.lines
        .slice(i)
        .find((l) => /^\s*constructor\(/.test(l))
        ?.trim();
      return [
        {
          name: m[1],
          base: m[2],
          implements: m[3]?.split(",").map((name) => name.trim()) ?? [],
          constructor: ctor ?? "(inherited)",
          at: `${f.path}:${i + 1}`,
        },
      ];
    }),
  );
  const placements = files.flatMap((f) =>
    f.lines.flatMap((line, i) => {
      const root = /Scope\.root\(\{ address: "([^"]+)"/.exec(line);
      const child = /scope\.child\(\s*([^,)]+)/.exec(line);
      if (!root && !child) return [];
      const near = f.lines.slice(i, i + 3).join("\n");
      const owner = enclosing(f.lines, i);
      const param = new RegExp(`function ${owner}\\(\\w+: (\\w+)`).exec(f.lines.join("\n"))?.[1];
      return [
        {
          label: root ? root[1] : child[1].replace(/[`"]/g, ""),
          root: Boolean(root),
          in: owner,
          inType: param ?? owner,
          constructs: root ? owner : (/new (\w+Harness)\(/.exec(near)?.[1] ?? null),
          at: `${f.path}:${i + 1}`,
        },
      ];
    }),
  );
  return { scope: { fields, methods, at: "runtime/scope.ts" }, verbs, harnesses, placements };
}

function run() {
  const out = execFileSync("node", ["--import", "./scripts/ts-specifiers.mjs", "page/run.ts"], {
    cwd: KERNEL,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const data = JSON.parse(out.toString());
  const byId = new Map(data.journal.map((e) => [e.id, e]));
  const depth = (e) => (byId.has(e.parentId) ? 1 + depth(byId.get(e.parentId)) : 0);
  data.journal = data.journal.map((e) => ({ ...e, depth: depth(e) }));
  return data;
}

function tlc() {
  const result = spawnSync("sh", ["specs/check.sh"], { cwd: KERNEL, encoding: "utf8" });
  const sections = result.stdout.split(/^== /m).slice(1);
  return {
    passed: result.status === 0,
    models: sections.map((section) => {
      const [title, ...body] = section.split("\n");
      const text = body.join("\n");
      const [, cfg, role] = /^(\S+) \((.*)\)$/.exec(title.trim()) ?? [undefined, title.trim(), ""];
      const counts = /(\d+) states generated, (\d+) distinct states found/.exec(text);
      const config = readFileSync(join(KERNEL, "specs", cfg), "utf8");
      const checks = [
        ...config.matchAll(/^(INVARIANTS?|PROPERTY|PROPERTIES)\s+([\s\S]*?)(?=^\w|$(?![\s\S]))/gm),
      ].flatMap(([, , names]) => names.split(/\s+/).filter(Boolean));
      return {
        cfg,
        role,
        checks,
        generated: counts ? Number(counts[1]) : null,
        distinct: counts ? Number(counts[2]) : null,
        verdict: /No error has been found/.test(text)
          ? "no error found"
          : (/negative control (violated .*)/.exec(text)?.[1] ?? text.trim().split("\n").at(-1)),
      };
    }),
  };
}

function vitest() {
  const result = spawnSync("npx", ["vitest", "run", "--reporter=json"], {
    cwd: KERNEL,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const report = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
  const suites = report.testResults.map((file) => ({
    file: relative(KERNEL, file.name),
    tests: file.assertionResults.map((t) => ({
      name: [...t.ancestorTitles, t.title].join(" › "),
      status: t.status,
    })),
  }));
  return {
    total: report.numTotalTests,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    suites,
  };
}

export function extract({ withSpecs = true } = {}) {
  const t0 = performance.now();
  const data = {
    generatedAt: new Date().toISOString(),
    nouns: nouns(),
    run: run(),
    specs: withSpecs ? { tlc: tlc(), vitest: vitest() } : null,
  };
  data.ms = Math.round(performance.now() - t0);
  return data;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log(
    JSON.stringify(extract({ withSpecs: !process.argv.includes("--no-specs") }), null, 2),
  );
}
