import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const tsc = fileURLToPath(new URL("../../../../node_modules/.bin/tsc", import.meta.url));

function typecheck(project: string): string {
  try {
    execFileSync(tsc, ["-p", fileURLToPath(new URL(`./l17/${project}`, import.meta.url))], {
      encoding: "utf8",
    });
    return "";
  } catch (error) {
    return String((error as { stdout?: string }).stdout);
  }
}

describe("agent intrinsics are scoped to agentick JSX files (L17)", () => {
  it("a React DOM file importing agentick rejects <message>; an agentick JSX file in the same program accepts it", () => {
    expect(typecheck("tsconfig.json")).toBe("");
  });

  // TODO(l17-react): compiler-react still augments React's global JSX; its own jsx-runtime closes this.
  it("negative control: once agentick/react is in the program, <message> leaks into React DOM files", () => {
    expect(typecheck("tsconfig.with-react.json")).toMatch(/dom\.tsx.*TS2578/);
  });
});
