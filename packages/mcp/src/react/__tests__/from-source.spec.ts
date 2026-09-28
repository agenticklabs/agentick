import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const tsx = fileURLToPath(new URL("../../../../../node_modules/.bin/tsx", import.meta.url));
const script = fileURLToPath(new URL("./render-from-source.ts", import.meta.url));

describe("<McpServers> and <Resources> run from source", () => {
  it("renders through createApp under a transpiler that doesn't apply this package's tsconfig", () => {
    const output = execFileSync(tsx, [script], {
      cwd: tmpdir(),
      encoding: "utf8",
    });
    expect(output).toBe("rendered");
  });
});
