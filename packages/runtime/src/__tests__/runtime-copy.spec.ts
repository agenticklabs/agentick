import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { DuplicateRuntimeError, claimRuntimeCopy } from "../substrate/runtime-copy.js";
import { RUNTIME_VERSION } from "../version.js";

const first = {
  version: "1.0.0-next.1",
  url: "file:///a/node_modules/@agentick/runtime/dist/x.js",
};

describe("claimRuntimeCopy", () => {
  it("throws DuplicateRuntimeError naming both copies when a second path loads", () => {
    const host: Record<symbol, unknown> = {};
    claimRuntimeCopy(first, host);
    const second = {
      version: "1.0.0-next.2",
      url: "file:///b/node_modules/@agentick/runtime/dist/x.js",
    };
    const thrown = (() => {
      try {
        claimRuntimeCopy(second, host);
      } catch (error) {
        return error;
      }
    })();
    expect(thrown).toBeInstanceOf(DuplicateRuntimeError);
    expect((thrown as DuplicateRuntimeError).message).toContain("1.0.0-next.1");
    expect((thrown as DuplicateRuntimeError).message).toContain("1.0.0-next.2");
    expect((thrown as DuplicateRuntimeError).message).toContain(second.url);
  });

  it("accepts re-evaluation of the same file", () => {
    const host: Record<symbol, unknown> = {};
    claimRuntimeCopy(first, host);
    expect(() => claimRuntimeCopy(first, host)).not.toThrow();
  });

  it("the loaded runtime has claimed the global slot", () => {
    const claimed = (globalThis as Record<symbol, unknown>)[Symbol.for("agentick.runtime")];
    expect(claimed).toMatchObject({ version: RUNTIME_VERSION });
  });

  it("RUNTIME_VERSION tracks the manifest version", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    );
    expect(RUNTIME_VERSION).toBe(manifest.version);
  });
});
