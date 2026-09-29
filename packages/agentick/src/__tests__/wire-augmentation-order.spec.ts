import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const tsc = fileURLToPath(new URL("../../../../node_modules/.bin/tsc", import.meta.url));
const fixtures = fileURLToPath(new URL("./wire-order/", import.meta.url));

async function diagnostics(tsconfig: string): Promise<string[]> {
  try {
    await promisify(execFile)(tsc, ["-p", tsconfig], { cwd: fixtures, encoding: "utf8" });
    return [];
  } catch (error) {
    return String((error as { stdout?: string }).stdout)
      .split("\n")
      .filter((line) => /error TS\d+/.test(line));
  }
}

describe("an adopter's Agentick.WireMethods block, against the real built-ins", () => {
  it.each(["tsconfig.contract-first.json", "tsconfig.contract-last.json"])(
    "%s: every built-in and adopter row stays typed on both entries",
    async (tsconfig) => {
      expect(await diagnostics(tsconfig)).toEqual([]);
    },
  );
});

describe("augmenting a module instead of the namespace", () => {
  it("is TS2300 on agentick/wire and @agentick/spec, and fails at first use on agentick/server", async () => {
    const lines = await diagnostics("tsconfig.wrong-paths.json");
    const at = (file: string) => lines.filter((line) => line.startsWith(`${file}(`));

    expect(at("wrong-wire.ts")).toEqual([expect.stringContaining("error TS2300")]);
    expect(at("wrong-spec.ts")).toEqual([expect.stringContaining("error TS2300")]);
    expect(at("wrong-server.ts")).toEqual([
      expect.stringMatching(/error TS2353: .*'"legacy\/server"' does not exist/),
    ]);
  });
});
