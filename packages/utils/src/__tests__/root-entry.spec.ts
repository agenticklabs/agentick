import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = resolve(import.meta.dirname, "..");

const RESOLVE_TS_AND_RECORD_LOADS = `
  import { existsSync } from "node:fs";
  import { registerHooks } from "node:module";
  import { fileURLToPath } from "node:url";
  const loaded = (globalThis[Symbol.for("loaded")] = []);
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL?.endsWith(".ts")) {
        const ts = new URL(specifier.replace(/\\.js$/, ".ts"), context.parentURL);
        if (existsSync(fileURLToPath(ts))) return next(ts.href, context);
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    },
  });
`;

function effectModulesLoadedBy(entry: string): string[] {
  const probe = `
    await import(${JSON.stringify(pathToFileURL(resolve(SRC, entry)).href)});
    console.log(JSON.stringify(globalThis[Symbol.for("loaded")].filter((url) => url.includes("/effect/"))));
  `;
  const output = execFileSync(
    "node",
    [
      "--no-warnings",
      "--import",
      `data:text/javascript,${encodeURIComponent(RESOLVE_TS_AND_RECORD_LOADS)}`,
      "--input-type=module",
      "-e",
      probe,
    ],
    { stdio: "pipe" },
  );
  return JSON.parse(output.toString()) as string[];
}

describe("entry points and Effect", () => {
  it("importing the root entry loads no effect module", () => {
    expect(effectModulesLoadedBy("index.ts")).toEqual([]);
  });

  it("importing the ./effect entry loads effect", () => {
    expect(effectModulesLoadedBy("effect.ts").length).toBeGreaterThan(0);
  });
});
