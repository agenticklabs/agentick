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
        if (
          ts.isPropertyAssignment(node) &&
          node.name.getText(sf) === "name" &&
          ts.isStringLiteral(node.initializer) &&
          /^[a-z][\w-]*:[a-z][\w:-]*$/.test(node.initializer.text)
        ) {
          let p = node.parent;
          let isCmd = false;
          for (let i = 0; i < 3 && p; i++, p = p.parent) {
            if (ts.isCallExpression(p) && /command|Command/.test(p.expression.getText(sf)))
              isCmd = true;
          }
          if (isCmd)
            file.commands.push({
              name: node.initializer.text,
              line: lineOf(sf, node.getStart(sf)),
            });
        }
        ts.forEachChild(node, (c) => visit(c, ts.isSourceFile(node) ? 0 : depth + 1));
      };
      ts.forEachChild(sf, (c) => visit(c, 0));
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
  };

  system.root = repo;
  return { system, sources };
}
