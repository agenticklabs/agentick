import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const KERNEL = resolve(import.meta.dirname, "../..");
const HOOK = join(KERNEL, "scripts/ts-specifiers.mjs");
const STRIP_ONLY = ["--no-warnings"];

const RECORD_LOADS = `data:text/javascript,${encodeURIComponent(`
  import { registerHooks } from "node:module";
  const loaded = (globalThis[Symbol.for("loaded")] = []);
  registerHooks({
    load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    },
  });
`)}`;

const drive = (preamble = "") => `
  ${preamble}
  const { Host } = await import("./host/host.ts");
  const { agent, system, timeline } = await import("./compiler/index.ts");
  const { scriptedAdapter, say, finish } = await import("./model/scripted.ts");
  const host = await Host.start({ agent: agent(() => [system("s"), timeline()]), model: scriptedAdapter([[say("plain node"), finish()]]) });
  const session = await host.hydrate("s1");
  const result = await (await session.send({ messages: "hi" })).result;
  await host[Symbol.asyncDispose]();
  const loaded = globalThis[Symbol.for("loaded")] ?? [];
  console.log(JSON.stringify({ response: result.response, effect: loaded.filter((url) => url.includes("/effect/")), loaded: loaded.length }));
`;

const run = (args: readonly string[], preamble?: string) =>
  JSON.parse(
    execFileSync("node", [...args, "--input-type=module", "-e", drive(preamble)], {
      cwd: KERNEL,
      stdio: "pipe",
    }).toString(),
  ) as { response: string; effect: string[]; loaded: number };

describe("plain Node 24", () => {
  it("runs a drive from TypeScript source with default type stripping and the one .js → .ts resolve hook", () => {
    expect(run([...STRIP_ONLY, "--import", HOOK]).response).toBe("plain node");
  });

  it("without the hook the workspace packages' .js specifiers do not resolve", () => {
    expect(() => run(STRIP_ONLY)).toThrow(
      /ERR_MODULE_NOT_FOUND[\s\S]*packages\/\w+\/src\/[\w-]+\.js/,
    );
  });
});

describe("the thesis — a full drive loads no Effect", () => {
  it("no module under /effect/ is loaded while a session drives an execution to completion", () => {
    const result = run([...STRIP_ONLY, "--import", HOOK, "--import", RECORD_LOADS]);
    expect(result.response).toBe("plain node");
    expect(result.loaded).toBeGreaterThan(100);
    expect(result.effect).toEqual([]);
  });

  it("the recorder sees effect when the drive also imports @agentick/utils/effect", () => {
    const result = run(
      [...STRIP_ONLY, "--import", HOOK, "--import", RECORD_LOADS],
      `await import("@agentick/utils/effect");`,
    );
    expect(result.effect.length).toBeGreaterThan(0);
  });
});
