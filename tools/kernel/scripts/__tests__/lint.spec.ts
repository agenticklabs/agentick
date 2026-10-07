import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const KERNEL = resolve(import.meta.dirname, "../..");
const SKIP = new Set(["node_modules", "specs/states"]);

function sources(dir = KERNEL): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP.has(relative(KERNEL, path)) ? [] : sources(path);
    return /\.(ts|mjs)$/.test(entry.name) ? [path] : [];
  });
}

const files = sources().map((path) => ({
  path: relative(KERNEL, path),
  text: readFileSync(path, "utf8"),
}));
const SELF = "scripts/__tests__/lint.spec.ts";

function hits(pattern: RegExp, except: readonly string[] = []): string[] {
  return files
    .filter((file) => file.path !== SELF && !except.includes(file.path))
    .flatMap((file) =>
      file.text
        .split("\n")
        .flatMap((line, i) => (pattern.test(line) ? [`${file.path}:${i + 1}`] : [])),
    );
}

const definition = (verb: string) =>
  new RegExp(`^\\s*(?:readonly\\s+|static\\s+|async\\s+)*${verb}\\s*[(<:?]`);

describe("lint — the kernel imports no second runtime", () => {
  it("no file imports effect", () => {
    expect(hits(/from\s+["']effect(\/|["'])/)).toEqual([]);
  });

  it("@agentick imports name only the Effect-free entries: spec, spec/blocks, model, utils", () => {
    expect(hits(/from\s+["']@agentick\/(?!(spec|spec\/blocks|model|utils)["'])/)).toEqual([]);
  });

  it("source is erasable TypeScript: no enum, namespace or parameter property", () => {
    expect(hits(/^\s*(export\s+)?(const\s+)?(enum|namespace)\s+\w/)).toEqual([]);
    const parameterProperty =
      /constructor\s*\((?:[^(){}]*,)?\s*(?:public|private|protected|readonly)\s/;
    expect(files.filter((file) => parameterProperty.test(file.text)).map((f) => f.path)).toEqual(
      [],
    );
  });
});

describe("lint — errors", () => {
  it("extends Error appears nowhere: every error is an AgentickError", () => {
    expect(hits(/extends Error\b/)).toEqual([]);
  });

  it("LifecycleHandlerError is never imported or raised (declared in v2, never raised there)", () => {
    expect(hits(/LifecycleHandlerError/)).toEqual([]);
  });
});

describe("lint — schemas", () => {
  it("no hand-rolled Standard Schema: no vendor string names the kernel", () => {
    expect(hits(/vendor:\s*"kernel/)).toEqual([]);
  });
});

describe("lint — six verbs, one relationship each", () => {
  it.each([
    ["child", ["runtime/scope.ts"]],
    ["derive", ["runtime/context.ts"]],
    ["extend", ["runtime/registry.ts"]],
    ["attach", ["substrate/bus.ts"]],
    ["scoped", ["runtime/context.ts", "substrate/journal.ts"]],
  ] as const)("%s is defined only in %j", (verb, homes) => {
    expect(hits(definition(verb), homes)).toEqual([]);
  });

  it("fork appears nowhere: it means branching a session", () => {
    expect(hits(/\bfork/i)).toEqual([]);
  });

  it("every harness is constructed from a Scope: no HarnessParent remains", () => {
    expect(hits(/HarnessParent/)).toEqual([]);
    expect(hits(/new \w*Harness\((?!.*scope|.*child\(|.*Scope\.root)/i)).toEqual([]);
  });
});
