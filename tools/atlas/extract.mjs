// Extracts the agentick system graph from source: packages, files, symbols,
// harnesses, bridge slots, ctx slots, wire methods, commands, crossings, TODOs.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function loadTypeScript(repo) {
  const store = path.join(repo, "node_modules/.pnpm");
  const v5 = fs
    .readdirSync(store)
    .filter((d) => /^typescript@5\./.test(d))
    .sort()
    .pop();
  if (!v5)
    throw new Error(
      "tools/atlas needs a TypeScript 5.x install in node_modules/.pnpm (TS 7 has no JS parser API)",
    );
  return require(path.join(store, v5, "node_modules/typescript"));
}

// Effect combinators that branch or handle errors. Each call counts as a decision point,
// because a parser sees them as plain calls.
export const EFFECT_BRANCHES = {
  Effect: [
    "catchTag",
    "catchTags",
    "catchAll",
    "catchAllCause",
    "catchAllDefect",
    "catchIf",
    "catchSome",
    "catchSomeCause",
    "orElse",
    "orElseFail",
    "orElseSucceed",
    "if",
    "when",
    "whenEffect",
    "unless",
    "unlessEffect",
    "match",
    "matchEffect",
    "matchCause",
    "matchCauseEffect",
    "filterOrFail",
    "filterOrElse",
    "filterOrDie",
  ],
  Option: ["match", "getOrElse", "orElse", "filter"],
  Either: ["match", "getOrElse", "orElse"],
  Exit: ["match", "matchEffect"],
  Cause: ["match"],
  Match: ["when", "whenOr", "whenAnd", "tag", "tags", "not", "orElse"],
  Stream: ["catchTag", "catchAll", "catchAllCause", "orElse", "when", "filter"],
};

function measureFunctions(ts, sf) {
  const fns = [];
  const isFn = (n) =>
    ts.isFunctionDeclaration(n) ||
    ts.isMethodDeclaration(n) ||
    ts.isArrowFunction(n) ||
    ts.isFunctionExpression(n) ||
    ts.isConstructorDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n);
  const nameOf = (n) => {
    if (n.name && !ts.isComputedPropertyName(n.name)) {
      const cls = ts.isClassLike(n.parent) && n.parent.name ? n.parent.name.text + "." : "";
      return cls + n.name.getText(sf);
    }
    if (ts.isConstructorDeclaration(n)) return (n.parent.name?.text ?? "class") + ".constructor";
    const p = n.parent;
    if (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p))
      return p.name.getText(sf);
    if (ts.isCallExpression(p)) {
      const callee = p.expression.getText(sf).replace(/\s+/g, "");
      const short = callee.length > 32 ? "…" + callee.slice(-32) : callee;
      for (let up = p.parent; up; up = up.parent) {
        if (
          isFn(up) &&
          (up.name ||
            ts.isVariableDeclaration(up.parent) ||
            ts.isPropertyAssignment(up.parent) ||
            ts.isPropertyDeclaration(up.parent))
        )
          return `${nameOf(up)} › ${short}`;
      }
      return `${short}(callback)`;
    }
    return "(anonymous)";
  };
  const effectBranch = (call) => {
    const e = call.expression;
    if (!ts.isPropertyAccessExpression(e) || !ts.isIdentifier(e.expression)) return false;
    return EFFECT_BRANCHES[e.expression.text]?.includes(e.name.text) ?? false;
  };
  const LOGICAL = new Set([
    ts.SyntaxKind.AmpersandAmpersandToken,
    ts.SyntaxKind.BarBarToken,
    ts.SyntaxKind.QuestionQuestionToken,
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken,
  ]);
  const measure = (fn) => {
    const m = { cc: 1, cog: 0, nest: 0, fx: 0 };
    const walk = (n, level) => {
      if (n !== fn && isFn(n)) return;
      let inc = 0;
      if (ts.isIfStatement(n)) {
        m.cc++;
        const elseIf = ts.isIfStatement(n.parent) && n.parent.elseStatement === n;
        m.cog += elseIf ? 1 : 1 + level;
        if (n.elseStatement && !ts.isIfStatement(n.elseStatement)) m.cog++;
        walk(n.expression, level);
        walk(n.thenStatement, level + 1);
        if (n.elseStatement)
          walk(n.elseStatement, ts.isIfStatement(n.elseStatement) ? level : level + 1);
        m.nest = Math.max(m.nest, level + 1);
        return;
      }
      if (
        ts.isConditionalExpression(n) ||
        ts.isForStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n) ||
        ts.isCatchClause(n)
      ) {
        m.cc++;
        m.cog += 1 + level;
        inc = 1;
      } else if (ts.isSwitchStatement(n)) {
        m.cog += 1 + level;
        inc = 1;
      } else if (ts.isCaseClause(n)) m.cc++;
      else if (ts.isBinaryExpression(n) && LOGICAL.has(n.operatorToken.kind)) {
        m.cc++;
        const parent = n.parent;
        const sameSequence =
          ts.isBinaryExpression(parent) && parent.operatorToken.kind === n.operatorToken.kind;
        if (!sameSequence) m.cog++;
      } else if (ts.isCallExpression(n) && effectBranch(n)) {
        m.cc++;
        m.fx++;
        m.cog += 1 + level;
      }
      if (inc) m.nest = Math.max(m.nest, level + 1);
      ts.forEachChild(n, (c) => walk(c, level + inc));
    };
    if (fn.body) ts.forEachChild(fn.body, (c) => walk(c, 0));
    return m;
  };
  const visit = (n) => {
    if (isFn(n) && n.body) {
      const m = measure(n);
      const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
      const end = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
      fns.push({ n: nameOf(n), l: start, len: end - start + 1, p: n.parameters.length, ...m });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return fns;
}

const COMMAND_NAME = /^[a-z][\w-]*:[a-z][\w:-]*$/;

function commandDeclaration(ts, sf, node) {
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  const prop = node.properties.find(
    (p) =>
      ts.isPropertyAssignment(p) &&
      p.name.getText(sf) === "name" &&
      ts.isStringLiteral(p.initializer) &&
      COMMAND_NAME.test(p.initializer.text),
  );
  if (!prop) return undefined;
  for (let p = node.parent, i = 0; i < 2 && p; i++, p = p.parent)
    if (ts.isCallExpression(p) && /command|Command/.test(p.expression.getText(sf)))
      return { name: prop.initializer.text, node: prop };
  return undefined;
}

function declaredName(ts, sf, n) {
  if (
    ts.isClassDeclaration(n) ||
    ts.isFunctionDeclaration(n) ||
    ts.isInterfaceDeclaration(n) ||
    ts.isTypeAliasDeclaration(n) ||
    ts.isEnumDeclaration(n)
  )
    return n.name?.text;
  if (ts.isConstructorDeclaration(n)) return "constructor";
  if (
    (ts.isMethodDeclaration(n) ||
      ts.isPropertyDeclaration(n) ||
      ts.isGetAccessorDeclaration(n) ||
      ts.isSetAccessorDeclaration(n)) &&
    !ts.isComputedPropertyName(n.name)
  )
    return n.name.getText(sf);
  if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) return n.name.text;
  return undefined;
}

const isFunctionLike = (ts, n) =>
  ts.isFunctionDeclaration(n) ||
  (ts.isVariableDeclaration(n) &&
    n.initializer &&
    (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)));

const calleeName = (ts, e) =>
  ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : undefined;

function scanSymbols(ts, sf) {
  const lineAt = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const out = { symbols: [], tops: [], effects: [], uses: [], news: [], calls: [], cleanups: [] };
  const walk = (n, ctx) => {
    const command = commandDeclaration(ts, sf, n);
    const name = command?.name ?? declaredName(ts, sf, n);
    if (name) {
      const member = ctx.cls && n.parent && ts.isClassLike(n.parent);
      out.symbols.push({
        name: member ? `${ctx.cls}.${name}` : name,
        start: lineAt(n.getStart(sf)),
        end: lineAt(n.getEnd()),
      });
      if (ts.isClassDeclaration(n) && n.name) ctx = { ...ctx, cls: n.name.text, owner: null };
      else if (member || (command && ctx.cls)) ctx = { ...ctx, owner: name };
      else if (!ctx.cls && !ctx.top && isFunctionLike(ts, n)) {
        ctx = { ...ctx, top: name };
        out.tops.push(name);
      }
    }
    const at = () => ({
      cls: ctx.cls,
      owner: ctx.owner,
      top: ctx.top,
      line: lineAt(n.getStart(sf)),
    });
    if (
      ts.isPropertyAccessExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ThisKeyword &&
      ctx.owner
    )
      out.uses.push({ cls: ctx.cls, owner: ctx.owner, name: n.name.text });
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression))
      out.news.push({ ...at(), to: n.expression.text });
    if (ts.isCallExpression(n)) {
      const callee = calleeName(ts, n.expression);
      const arg = n.arguments[0];
      if (
        callee === "commandEffect" &&
        arg &&
        (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) &&
        COMMAND_NAME.test(arg.text)
      )
        out.effects.push({ ...at(), to: arg.text });
      if (ts.isIdentifier(n.expression)) out.calls.push({ ...at(), callee });
      const call = n.expression.getText(sf).replace(/\s+/g, " ");
      if (callee === "onClose" || (callee === "defer" && /owner\.defer$/i.test(call)))
        out.cleanups.push({ ...at(), call: call.length > 60 ? "…" + call.slice(-59) : call });
    }
    ts.forEachChild(n, (c) => walk(c, ctx));
  };
  walk(sf, { cls: null, owner: null, top: null });
  return out;
}

function commandGraph(scans) {
  const edges = [];
  for (const [file, s] of Object.entries(scans)) {
    const byClass = new Map();
    const of = (cls) =>
      byClass.get(cls) ?? byClass.set(cls, { uses: new Map(), effects: new Map() }).get(cls);
    for (const u of s.uses) {
      const c = of(u.cls);
      if (!c.uses.has(u.owner)) c.uses.set(u.owner, new Set());
      c.uses.get(u.owner).add(u.name);
    }
    const loose = [];
    for (const e of s.effects) {
      if (!e.cls || !e.owner) {
        loose.push(e);
        continue;
      }
      const c = of(e.cls);
      if (!c.effects.has(e.owner)) c.effects.set(e.owner, []);
      c.effects.get(e.owner).push(e);
    }
    for (const [cls, c] of byClass) {
      const reached = new Set();
      const owners = [...new Set([...c.uses.keys(), ...c.effects.keys()])];
      for (const command of owners.filter((o) => o.includes(":"))) {
        const seen = new Set([command]);
        const queue = [command];
        while (queue.length) {
          const owner = queue.shift();
          for (const e of c.effects.get(owner) ?? []) {
            reached.add(e);
            edges.push({ from: command, to: e.to, file, line: e.line, via: owner });
          }
          for (const next of c.uses.get(owner) ?? [])
            if (!seen.has(next) && (c.uses.has(next) || c.effects.has(next))) {
              seen.add(next);
              queue.push(next);
            }
        }
      }
      for (const list of c.effects.values())
        for (const e of list)
          if (!reached.has(e))
            edges.push({ from: `${cls}.${e.owner}`, to: e.to, file, line: e.line });
    }
    for (const e of loose) edges.push({ from: e.top ?? file, to: e.to, file, line: e.line });
  }
  for (const e of edges) if (e.via === e.from) delete e.via;
  return edges;
}

function constructionGraph(scans, constructible) {
  const tops = new Map();
  for (const s of Object.values(scans))
    for (const name of new Set(s.tops)) tops.set(name, (tops.get(name) ?? 0) + 1);
  const builders = new Map();
  for (const s of Object.values(scans)) {
    for (const n of s.news)
      if (n.top && !n.cls && tops.get(n.top) === 1 && constructible.has(n.to)) {
        if (!builders.has(n.top)) builders.set(n.top, { builds: new Set(), calls: new Set() });
        builders.get(n.top).builds.add(n.to);
      }
    for (const c of s.calls)
      if (c.top && !c.cls && tops.get(c.top) === 1) {
        if (!builders.has(c.top)) builders.set(c.top, { builds: new Set(), calls: new Set() });
        builders.get(c.top).calls.add(c.callee);
      }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const b of builders.values())
      for (const callee of b.calls)
        for (const to of builders.get(callee)?.builds ?? [])
          if (!b.builds.has(to)) {
            b.builds.add(to);
            changed = true;
          }
  }
  const edges = [];
  for (const [file, s] of Object.entries(scans)) {
    for (const n of s.news)
      if (constructible.has(n.to) && (n.cls || n.top))
        edges.push({ from: n.cls ?? n.top, to: n.to, file, line: n.line });
    for (const c of s.calls)
      if (c.callee !== c.top && (c.cls || c.top))
        for (const to of builders.get(c.callee)?.builds ?? [])
          edges.push({ from: c.cls ?? c.top, to, file, line: c.line, via: c.callee });
  }
  return edges;
}

const normalize = (s) => s.replace(/\s+/g, " ").trim();
const packageOf = (file) => file.split("/").slice(0, 2).join("/");

export function refIndex(sources, symbols) {
  const files = new Map();
  const byText = new Map();
  const bySymbol = new Map();
  for (const [file, text] of Object.entries(sources)) {
    const lines = text.split("\n").map(normalize);
    files.set(file, { lines, symbols: symbols[file] ?? [] });
    for (const l of lines) {
      if (!byText.has(l)) byText.set(l, new Set());
      byText.get(l).add(file);
    }
    for (const s of symbols[file] ?? []) {
      if (!bySymbol.has(s.name)) bySymbol.set(s.name, new Set());
      bySymbol.get(s.name).add(file);
    }
  }
  return { files, byText, bySymbol };
}

const isGenericText = (text, hits) => text.replace(/\s/g, "").length < 8 || hits > 3;

export function anchorRef(ref, index) {
  const f = index.files.get(ref.file);
  const text = f?.lines[ref.line - 1];
  if (text === undefined) return {};
  const symbol = f.symbols
    .filter((s) => s.start <= ref.line && ref.line <= s.end)
    .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
  const anchor = { text };
  if (symbol) anchor.symbol = symbol.name;
  const hits = f.lines.filter((l) => l === text).length;
  if (symbol && isGenericText(text, hits)) anchor.offset = ref.line - symbol.start;
  return anchor;
}

const nearest = (lines, target) =>
  lines.reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a));

function locate(ref, f) {
  const hits = [];
  f.lines.forEach((l, i) => l === ref.text && hits.push(i + 1));
  if (!hits.length) return undefined;
  const ranges = ref.symbol ? f.symbols.filter((s) => s.name === ref.symbol) : [];
  const inSymbol = hits.filter((h) => ranges.some((r) => r.start <= h && h <= r.end));
  if (!isGenericText(ref.text, hits.length))
    return nearest(inSymbol.length ? inSymbol : hits, ref.line);
  if (!inSymbol.length) return undefined;
  const targets = ref.offset == null ? [ref.line] : ranges.map((r) => r.start + ref.offset);
  return inSymbol.reduce((a, b) =>
    Math.min(...targets.map((t) => Math.abs(b - t))) <
    Math.min(...targets.map((t) => Math.abs(a - t)))
      ? b
      : a,
  );
}

export function resolveRef(ref, index) {
  const own = index.files.get(ref.file);
  if (ref.text == null)
    return {
      status: own && ref.line <= own.lines.length ? "unanchored" : "lost",
      file: ref.file,
      line: ref.line,
    };
  const here = own && locate(ref, own);
  if (here) return { status: here === ref.line ? "ok" : "shifted", file: ref.file, line: here };
  const generic = ref.text.replace(/\s/g, "").length < 8;
  const elsewhere = [
    ...((generic ? index.bySymbol.get(ref.symbol) : index.byText.get(ref.text)) ?? []),
  ]
    .filter((f) => f !== ref.file)
    .sort(
      (a, b) => (packageOf(b) === packageOf(ref.file)) - (packageOf(a) === packageOf(ref.file)),
    );
  for (const file of elsewhere) {
    const line = locate(ref, index.files.get(file));
    if (line) return { status: "moved", file, line };
  }
  const symbol = own?.symbols.find((s) => s.name === ref.symbol);
  return { status: "lost", file: ref.file, line: symbol?.start ?? ref.line };
}

export function resolveAnchor(anchor, files) {
  const find = (f) =>
    f.exports.find((e) => e.name === anchor.symbol && !e.kind.startsWith("re-export")) ??
    f.classes.find((c) => c.name === anchor.symbol);
  const own = files.find((f) => f.id === anchor.file);
  const hit = own && find(own);
  if (hit) return { status: "ok", file: anchor.file, line: hit.line };
  for (const f of files) {
    const h = find(f);
    if (h) return { status: "moved", file: f.id, line: h.line };
  }
  return { status: "lost", file: anchor.file };
}

export function* refsIn(doc, path) {
  if (Array.isArray(doc)) {
    for (const [i, v] of doc.entries()) yield* refsIn(v, `${path}/${v?.id ?? i}`);
    return;
  }
  if (!doc || typeof doc !== "object") return;
  if (typeof doc.file === "string" && Number.isInteger(doc.line)) yield [path, doc];
  for (const [k, v] of Object.entries(doc))
    if (v && typeof v === "object") yield* refsIn(v, `${path}/${k}`);
}

function compareOwnership(own, system) {
  const classesOf = new Map((own?.nodes ?? []).map((n) => [n.id, n.classes ?? []]));
  const parentOf = new Map(
    system.files.flatMap((f) => f.classes.map((c) => [c.name, c.extends?.replace(/<[\s\S]*/, "")])),
  );
  const unknownClasses = [...classesOf].flatMap(([node, cs]) =>
    cs.filter((c) => !parentOf.has(c)).map((name) => ({ node, name })),
  );
  const withAncestors = (classes) => {
    const all = new Set();
    for (let c of classes) for (; c && !all.has(c); c = parentOf.get(c)) all.add(c);
    return all;
  };
  const evidence = (e) => {
    const from = withAncestors(classesOf.get(e.from) ?? []);
    const to = new Set(classesOf.get(e.to));
    if (!from.size || !to.size) return undefined;
    return system.constructions.filter((c) => from.has(c.from) && to.has(c.to));
  };
  const edges = (own?.edges ?? []).map((e) => (e.kind === "own" ? evidence(e) : undefined));
  const nodeOf = new Map([...classesOf].flatMap(([node, cs]) => cs.map((c) => [c, node])));
  const modeled = new Set((own?.edges ?? []).map((e) => `${e.from}>${e.to}`));
  const unmodeled = new Map();
  for (const c of system.constructions) {
    const from = nodeOf.get(c.from),
      to = nodeOf.get(c.to);
    if (!from || !to || from === to || modeled.has(`${from}>${to}`)) continue;
    const key = `${from}>${to}`;
    if (!unmodeled.has(key)) unmodeled.set(key, { from, to, sites: [] });
    unmodeled.get(key).sites.push(c);
  }
  return { edges, unmodeled: [...unmodeled.values()], unknownClasses };
}

// Resolves every curated and concept reference against the current code. Returns the curated
// document with current locations inline and a drift report.
export function resolveAtlas({ curated, concepts }, index, system) {
  const served = structuredClone(curated ?? {});
  const counts = { ok: 0, shifted: 0, moved: 0, lost: 0, unanchored: 0 };
  const refs = [];
  const visit = (doc, root) => {
    for (const [path, ref] of refsIn(doc, root)) {
      const r = resolveRef(ref, index);
      counts[r.status]++;
      if (r.status === "ok") continue;
      refs.push({
        path,
        where: ref.label ?? ref.action ?? "",
        ...r,
        was: { file: ref.file, line: ref.line },
      });
      if (doc === served) Object.assign(ref, r);
    }
  };
  visit(served, "curated");
  visit(concepts ?? {}, "concepts");
  const anchors = [];
  for (const [id, c] of Object.entries(concepts ?? {}))
    for (const [i, a] of (c.anchors ?? []).entries()) {
      const r = resolveAnchor(a, system.files);
      if (r.status !== "ok")
        anchors.push({
          path: `concepts/${id}/anchors/${i}`,
          symbol: a.symbol,
          ...r,
          was: { file: a.file },
        });
    }
  const ownership = compareOwnership(served.ownership, system);
  served.ownership?.edges?.forEach((e, i) => {
    if (ownership.edges[i]) e.evidence = ownership.edges[i];
  });
  if (served.ownership) served.ownership.unmodeled = ownership.unmodeled;
  served.drift = { counts, refs, anchors, unknownClasses: ownership.unknownClasses };
  return served;
}

export function extract(repo) {
  const ts = loadTypeScript(repo);
  const PKGS = path.join(repo, "packages");
  const git = (cmd) => execSync(`git ${cmd}`, { cwd: repo }).toString().trim();

  const dirty = new Set(
    git("status --porcelain")
      .split("\n")
      .filter(Boolean)
      .map((l) => l.slice(3).trim()),
  );

  function walk(dir, acc = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, acc);
      else if (/\.(ts|tsx)$/.test(e.name) && !e.name.endsWith(".d.ts")) acc.push(p);
    }
    return acc;
  }

  const isTest = (rel) =>
    /__tests__|\.spec\.|\.test\.|__bench__|\/testing\//.test(rel) &&
    !/\/testing\/(?!.*spec)/.test(rel)
      ? true
      : /__tests__|\.spec\.|\.test\.|__bench__/.test(rel);

  const CROSSING = [
    ["Effect.runPromise", /\bEffect\.runPromise(Exit)?\(/],
    ["Effect.runFork", /\bEffect\.runFork\(/],
    ["Effect.runSync", /\bEffect\.runSync(Exit)?\(/],
    ["Runtime.run*", /\bRuntime\.run(Promise|Fork|Sync)(Exit)?\(/],
    ["managedRuntime.run*", /\b(runtime|managed|rt)\.run(Promise|Fork|Sync)(Exit)?\(/],
    ["runHarnessProtocol", /\brunHarnessProtocol(On)?\(/],
    ["runHarnessStream", /\brunHarnessStream\(/],
    ["runDetached", /\brunDetached\(/],
    ["owner.run", /\bowner\.(run|runResult)\(/],
    ["owner.fork", /\bowner\.fork\(/],
    ["fromPromise", /\bfromPromise\(/],
    ["Effect.promise/tryPromise", /\bEffect\.(promise|tryPromise)\(/],
  ];

  const pkgDirs = fs
    .readdirSync(PKGS)
    .filter((d) => fs.existsSync(path.join(PKGS, d, "package.json")));
  const packages = [];
  const files = [];
  const harnessClasses = [];
  const slots = [];
  const ctxSlots = [];
  const wire = [];
  const sources = {};
  const scans = {};
  const nameToPkg = new Map();

  for (const d of pkgDirs) {
    const pj = JSON.parse(fs.readFileSync(path.join(PKGS, d, "package.json"), "utf8"));
    nameToPkg.set(pj.name, d);
  }

  const workspaceDep = (spec) => {
    if (spec.startsWith(".")) return undefined;
    const parts = spec.split("/");
    const name = spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    return nameToPkg.has(name) ? name : undefined;
  };

  function readmeLead(dir) {
    const f = path.join(PKGS, dir, "README.md");
    if (!fs.existsSync(f)) return "";
    const lines = fs.readFileSync(f, "utf8").split("\n");
    const paras = [];
    let cur = [];
    for (const l of lines) {
      if (/^#/.test(l) || /^```/.test(l) || /^\s*[|>-]/.test(l) || /^</.test(l)) {
        if (cur.length) break;
        continue;
      }
      if (!l.trim()) {
        if (cur.length) break;
        continue;
      }
      cur.push(l.trim());
    }
    paras.push(cur.join(" "));
    return paras.join("").slice(0, 600);
  }

  function lineOf(sf, pos) {
    return sf.getLineAndCharacterOfPosition(pos).line + 1;
  }

  for (const d of pkgDirs) {
    const pj = JSON.parse(fs.readFileSync(path.join(PKGS, d, "package.json"), "utf8"));
    const deps = Object.keys(pj.dependencies ?? {}).filter((n) => nameToPkg.has(n));
    const peer = Object.keys(pj.peerDependencies ?? {}).filter((n) => nameToPkg.has(n));
    const devDeps = Object.keys(pj.devDependencies ?? {}).filter((n) => nameToPkg.has(n));
    const srcDir = path.join(PKGS, d, "src");
    const all = fs.existsSync(srcDir) ? walk(srcDir) : [];
    const pkg = {
      id: pj.name,
      dir: d,
      description: pj.description ?? "",
      readme: readmeLead(d),
      deps: [...new Set([...deps, ...peer])],
      devDeps,
      exportsMap: Object.keys(pj.exports ?? {}),
      loc: { prod: 0, test: 0 },
      files: 0,
      testFiles: 0,
      tests: 0,
      crossings: 0,
      todos: 0,
      fns: 0,
      ccMax: 0,
      cogMax: 0,
      cogSum: 0,
      over10: 0,
      dirty: 0,
    };
    sources[d] = {};
    for (const abs of all) {
      const rel = path.relative(repo, abs);
      const text = fs.readFileSync(abs, "utf8");
      const loc = text.split("\n").filter((l) => l.trim()).length;
      if (isTest(rel)) {
        pkg.loc.test += loc;
        pkg.testFiles++;
        pkg.tests += (
          text.match(/^\s*(it|test)(\.each\([^)]*\))?(\.(skip|only|todo))?\(/gm) ?? []
        ).length;
        continue;
      }
      pkg.loc.prod += loc;
      pkg.files++;
      sources[d][rel] = text;
      const sf = ts.createSourceFile(
        abs,
        text,
        ts.ScriptTarget.Latest,
        true,
        abs.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const file = {
        id: rel,
        pkg: pj.name,
        loc,
        dirty: dirty.has(rel),
        imports: [],
        localImports: [],
        exports: [],
        classes: [],
        commands: [],
        crossings: [],
        todos: [],
        cx: null,
        fns: [],
      };
      if (file.dirty) pkg.dirty++;
      const importSet = new Set();
      const localSet = new Set();
      const visit = (node, depth) => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier)
        ) {
          const spec = node.moduleSpecifier.text;
          const dep = workspaceDep(spec);
          if (dep && dep !== pj.name) importSet.add(dep);
          if (spec.startsWith(".")) {
            let target = path.resolve(path.dirname(abs), spec).replace(/\.js$/, "");
            for (const cand of [target + ".ts", target + ".tsx", path.join(target, "index.ts")]) {
              if (fs.existsSync(cand)) {
                localSet.add(path.relative(repo, cand));
                break;
              }
            }
          }
        }
        if (
          ts.isModuleDeclaration(node) &&
          ts.isStringLiteral(node.name) &&
          node.body &&
          ts.isModuleBlock(node.body)
        ) {
          for (const st of node.body.statements) {
            if (ts.isInterfaceDeclaration(st)) {
              for (const m of st.members) {
                if (!m.name) continue;
                const entry = {
                  name: m.name.getText(sf).replace(/["']/g, ""),
                  type: m.type ? m.type.getText(sf).slice(0, 160) : "",
                  pkg: pj.name,
                  file: rel,
                  line: lineOf(sf, m.getStart(sf)),
                  target: node.name.text,
                };
                if (st.name.text === "HookBridges") slots.push(entry);
                else if (st.name.text === "ToolHandlerCtxExtensions") ctxSlots.push(entry);
              }
            }
          }
        }
        if (
          ts.isModuleDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "Agentick" &&
          node.body &&
          ts.isModuleBlock(node.body)
        ) {
          for (const st of node.body.statements) {
            if (
              ts.isInterfaceDeclaration(st) &&
              /^Wire(Methods|Notifications)$/.test(st.name.text)
            ) {
              for (const m of st.members) {
                if (!m.name) continue;
                wire.push({
                  name: m.name.getText(sf).replace(/["']/g, ""),
                  kind: st.name.text === "WireMethods" ? "method" : "notification",
                  pkg: pj.name,
                  file: rel,
                  line: lineOf(sf, m.getStart(sf)),
                });
              }
            }
          }
        }
        if (depth === 0) {
          const mods = ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : [];
          const exported = mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
          if (exported) {
            const kind = ts.isClassDeclaration(node)
              ? "class"
              : ts.isFunctionDeclaration(node)
                ? "function"
                : ts.isInterfaceDeclaration(node)
                  ? "interface"
                  : ts.isTypeAliasDeclaration(node)
                    ? "type"
                    : ts.isVariableStatement(node)
                      ? "const"
                      : ts.isEnumDeclaration(node)
                        ? "enum"
                        : undefined;
            if (kind === "const") {
              for (const decl of node.declarationList.declarations)
                file.exports.push({
                  name: decl.name.getText(sf),
                  kind,
                  line: lineOf(sf, decl.getStart(sf)),
                });
            } else if (kind && node.name) {
              file.exports.push({
                name: node.name.getText(sf),
                kind,
                line: lineOf(sf, node.getStart(sf)),
              });
            }
          }
          if (
            ts.isExportDeclaration(node) &&
            node.exportClause &&
            ts.isNamedExports(node.exportClause)
          ) {
            for (const el of node.exportClause.elements)
              file.exports.push({
                name: el.name.text,
                kind: node.isTypeOnly || el.isTypeOnly ? "re-export type" : "re-export",
                line: lineOf(sf, el.getStart(sf)),
              });
          }
        }
        if (ts.isClassDeclaration(node) && node.name) {
          const ext = node.heritageClauses
            ?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
            ?.types[0]?.expression.getText(sf);
          const impl =
            node.heritageClauses
              ?.find((h) => h.token === ts.SyntaxKind.ImplementsKeyword)
              ?.types.map((t) => t.expression.getText(sf)) ?? [];
          const cls = {
            name: node.name.text,
            extends: ext,
            implements: impl,
            line: lineOf(sf, node.getStart(sf)),
            abstract: (ts.getModifiers(node) ?? []).some(
              (m) => m.kind === ts.SyntaxKind.AbstractKeyword,
            ),
          };
          file.classes.push(cls);
          harnessClasses.push({ ...cls, pkg: pj.name, file: rel });
        }
        const command = commandDeclaration(ts, sf, node);
        if (command)
          file.commands.push({ name: command.name, line: lineOf(sf, command.node.getStart(sf)) });
        ts.forEachChild(node, (c) => visit(c, ts.isSourceFile(node) ? 0 : depth + 1));
      };
      ts.forEachChild(sf, (c) => visit(c, 0));
      scans[rel] = scanSymbols(ts, sf);
      const measured = measureFunctions(ts, sf);
      file.cx = {
        fns: measured.length,
        ccMax: Math.max(0, ...measured.map((f) => f.cc)),
        cogMax: Math.max(0, ...measured.map((f) => f.cog)),
        cogSum: measured.reduce((s, f) => s + f.cog, 0),
        over10: measured.filter((f) => f.cc > 10).length,
      };
      file.fns = measured
        .filter((f) => f.cc >= 3 || f.cog >= 5 || f.len >= 40)
        .sort((a, b) => b.cog - a.cog || b.cc - a.cc);
      file.allFns = measured
        .filter((f) => !f.n.includes("›"))
        .map(({ n, l, len, cc, cog }) => ({ n, l, len, cc, cog }))
        .sort((a, b) => a.l - b.l);
      const lines = text.split("\n");
      lines.forEach((l, i) => {
        const trimmed = l.trim();
        if (trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
          const todo = l.match(/TODO(\(([^)]+)\))?:?\s*(.*)/);
          if (todo)
            file.todos.push({ line: i + 1, tag: todo[2] ?? "", text: todo[3].slice(0, 200) });
          return;
        }
        for (const [kind, re] of CROSSING)
          if (re.test(l)) file.crossings.push({ line: i + 1, kind });
      });
      file.imports = [...importSet];
      file.localImports = [...localSet];
      pkg.crossings += file.crossings.filter(
        (c) => !/^owner|fromPromise|Effect\.(promise|tryPromise)/.test(c.kind),
      ).length;
      pkg.todos += file.todos.length;
      pkg.fns += file.cx.fns;
      pkg.ccMax = Math.max(pkg.ccMax, file.cx.ccMax);
      pkg.cogMax = Math.max(pkg.cogMax, file.cx.cogMax);
      pkg.cogSum += file.cx.cogSum;
      pkg.over10 += file.cx.over10;
      files.push(file);
    }
    packages.push(pkg);
  }

  // Harnesses: classes whose extends-chain reaches BaseHarness.
  const byName = new Map();
  for (const c of harnessClasses) if (!byName.has(c.name)) byName.set(c.name, c);
  const isHarness = (name, seen = new Set()) => {
    if (!name || seen.has(name)) return false;
    if (name === "BaseHarness" || /^BaseHarness</.test(name)) return true;
    seen.add(name);
    const c = byName.get(name.replace(/<.*/, ""));
    return c ? isHarness(c.extends?.replace(/<[\s\S]*/, ""), seen) : false;
  };
  const harnesses = harnessClasses
    .filter((c) => c.name !== "BaseHarness" && isHarness(c.extends?.replace(/<[\s\S]*/, "")))
    .map((c) => ({
      id: c.name,
      pkg: c.pkg,
      file: c.file,
      line: c.line,
      extends: c.extends?.replace(/<[\s\S]*/, ""),
      abstract: c.abstract,
      commands: files.find((f) => f.id === c.file)?.commands.map((x) => x.name) ?? [],
    }));

  const system = {
    generatedAt: new Date().toISOString(),
    commit: git("rev-parse --short HEAD"),
    branch: git("rev-parse --abbrev-ref HEAD"),
    dirtyCount: dirty.size,
    packages,
    files,
    harnesses,
    slots,
    ctxSlots,
    wire,
    commandCalls: commandGraph(scans),
    constructions: constructionGraph(
      scans,
      new Set(
        harnessClasses
          .filter(
            (c) => !/(Error|Failed|Exception)$/.test(c.name) && !/Error/.test(c.extends ?? ""),
          )
          .map((c) => c.name),
      ),
    ),
    cleanups: Object.entries(scans).flatMap(([file, s]) =>
      s.cleanups.map((c) => ({ file, line: c.line, call: c.call, owner: c.cls ?? c.top })),
    ),
  };

  system.root = repo;
  const symbols = Object.fromEntries(Object.entries(scans).map(([f, s]) => [f, s.symbols]));
  return { system, sources, symbols };
}
