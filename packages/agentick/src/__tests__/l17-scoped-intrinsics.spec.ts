import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const tsc = fileURLToPath(new URL("../../../../node_modules/.bin/tsc", import.meta.url));
const project = fileURLToPath(new URL("./l17/tsconfig.json", import.meta.url));

function typecheck(): string {
  try {
    execFileSync(tsc, ["-p", project], { encoding: "utf8" });
    return "";
  } catch (error) {
    return String((error as { stdout?: string }).stdout);
  }
}

describe("agent intrinsics are scoped to agent JSX files (L17)", () => {
  it("React DOM files reject <message> with agentick and agentick/react in the program; agentick/react and agentick JSX files accept it", () => {
    expect(typecheck()).toBe("");
  });
});
