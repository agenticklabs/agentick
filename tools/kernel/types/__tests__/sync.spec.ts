import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const KERNEL = resolve(import.meta.dirname, "../..");
const SPEC_SOURCE = resolve(KERNEL, "../../packages/spec/src/data");
const COPIES = join(KERNEL, "types/spec");
const SCRIPT = join(KERNEL, "scripts/sync-types.mjs");

function check(target = COPIES): { code: number; output: string } {
  try {
    const output = execFileSync("node", [SCRIPT, "--check"], {
      env: { ...process.env, SYNC_TYPES_TARGET: target },
      stdio: "pipe",
    });
    return { code: 0, output: output.toString() };
  } catch (error) {
    const failure = error as { status: number; stderr: Buffer };
    return { code: failure.status, output: failure.stderr.toString() };
  }
}

const withoutHeader = (file: string) =>
  readFileSync(join(COPIES, file), "utf8").split("\n").slice(1).join("\n");

describe("types/spec", () => {
  it("matches what scripts/sync-types.mjs would generate from packages/spec", () => {
    expect(check()).toMatchObject({ code: 0 });
  });

  it("whole-file copies are byte-identical to their source after the one header line", () => {
    for (const file of ["standard-schema.ts", "content-blocks.ts", "message-source.ts"]) {
      expect(withoutHeader(file)).toBe(readFileSync(join(SPEC_SOURCE, file), "utf8"));
    }
  });

  it("every extracted declaration appears verbatim in the source file its marker names", () => {
    const extracted = readFileSync(join(COPIES, "extracted.ts"), "utf8");
    const blocks = extracted.split(/^\/\/ packages\/spec\/src\/data\/(\S+):\d+\n/m).slice(1);
    expect(blocks.length).toBeGreaterThan(0);
    for (let i = 0; i < blocks.length; i += 2) {
      const [file, text] = [blocks[i]!, blocks[i + 1]!.trimEnd()];
      expect(readFileSync(join(SPEC_SOURCE, file), "utf8")).toContain(text);
    }
  });

  it("--check fails on an edited copy and on a file it did not generate", () => {
    const target = mkdtempSync(join(tmpdir(), "kernel-types-"));
    try {
      cpSync(COPIES, target, { recursive: true });
      const edited = join(target, "extracted.ts");
      writeFileSync(edited, readFileSync(edited, "utf8").replace("readOnlyHint", "readOnlyHnt"));
      writeFileSync(join(target, "handwritten.ts"), "export {};\n");
      const result = check(target);
      expect(result.code).toBe(1);
      expect(result.output).toContain("extracted.ts, handwritten.ts");
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });
});
