/**
 * What is true of this engine and not of the contract: what a program can reach, how the
 * wrapper keeps psychoscript's answers and locations honest, and the language subset.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CodeBindings, CodeExecuteResult } from "@agentick/code";
import { fakeCodeHarness, type FakeCodeHarnessBundle } from "@agentick/code/testing";

import type { PsychoscriptConfig } from "../capabilities.js";
import { psychoscriptRuntimeInstance } from "../testing/psychoscript-runtime-instance.js";

let bundle: FakeCodeHarnessBundle;

async function open(config: PsychoscriptConfig = {}): Promise<void> {
  bundle = await fakeCodeHarness({ runtime: psychoscriptRuntimeInstance(config) });
}

function run(source: string, bindings?: CodeBindings): Promise<CodeExecuteResult> {
  return bundle.harness.execute({ source, ...(bindings === undefined ? {} : { bindings }) });
}

async function value(source: string, bindings?: CodeBindings): Promise<unknown> {
  const result = await run(source, bindings);
  if (result.outcome !== "returned") throw new Error(`expected a value, got ${result.outcome}`);
  return result.value;
}

afterEach(async () => {
  await bundle.close();
});

describe("containment — a program reaches only its bindings", () => {
  beforeEach(() => open());

  it.each([
    "process",
    "fetch",
    "setTimeout",
    "setInterval",
    "queueMicrotask",
    "globalThis",
    "eval",
    "Intl",
  ])("`%s` is not reachable", async (name) => {
    expect(await value(`return typeof ${name};`)).toBe("undefined");
  });

  it("`require` binds host globals only — there is no module system behind it", async () => {
    const result = await run(`return require("fs").readFileSync("/etc/passwd");`);
    expect(result.outcome).toBe("threw");
  });

  it("a function cannot be handed to a binding", async () => {
    const result = await run(`return await sink(() => 1);`, { sink: async () => "reached" });
    expect(result.outcome).toBe("threw");
    if (result.outcome === "threw") expect(result.error.message).toContain("function");
  });
});

describe("answers", () => {
  beforeEach(() => open());

  it("a returned null is a value, and a missing return is not", async () => {
    expect(await run(`return null;`)).toMatchObject({ outcome: "returned", value: null });
    expect((await run(`const x = 1;`)).outcome).toBe("no-value");
    expect((await run(`return undefined;`)).outcome).toBe("no-value");
  });

  it("values cross as JSON would copy them", async () => {
    expect(
      await value(`return { at: new Date(0), skipped: undefined, list: [1, "two"] };`),
    ).toEqual({
      at: "1970-01-01T00:00:00.000Z",
      list: [1, "two"],
    });
  });

  it("an error names the line the model wrote, not the wrapper's", async () => {
    const result = await run(`const a = 1;\nconst b = 2;\nthrow new TypeError("on line three");`);
    expect(result.outcome).toBe("threw");
    if (result.outcome !== "threw") return;
    expect(result.error).toMatchObject({ name: "TypeError", message: "on line three" });
    expect(result.error.stack).toContain("<program>:3:");
  });

  it("a syntax error is an answer with the model's own position", async () => {
    const result = await run(`const ok = 1;\nreturn syntax error here;`);
    expect(result.outcome).toBe("threw");
    if (result.outcome !== "threw") return;
    expect(result.error.name).toBe("SyntaxError");
    expect(result.error.stack).toContain("<program>:2:");
  });

  it("a binding's rejection reaches the program as an error it can catch", async () => {
    const answer = await value(
      `try { await tools.fail({}); } catch (error) { return "caught: " + error.message; }`,
      { tools: { fail: async (): Promise<unknown> => Promise.reject(new Error("no such row")) } },
    );
    expect(answer).toBe("caught: no such row");
  });
});

describe("bindings", () => {
  beforeEach(() => open());

  it("a namespace of data is frozen all the way down", async () => {
    const answer = await value(
      `try { config.limits.rows = 9; } catch (error) { return "refused"; } return config.limits.rows;`,
      { config: { limits: { rows: 5 } } },
    );
    expect(answer).toBe("refused");
  });

  it("a namespace mixing calls and data is frozen too", async () => {
    const answer = await value(
      `try { tools.limit = 9; } catch { return ["refused", tools.limit, await tools.search({})]; }`,
      { tools: { search: async (): Promise<unknown> => "hit", limit: 5 } },
    );
    expect(answer).toEqual(["refused", 5, "hit"]);
  });

  it("a namespace of calls lists its members and names the missing one", async () => {
    const bindings = {
      tools: {
        search: async (): Promise<unknown> => "hit",
        fetch: async (): Promise<unknown> => "page",
      },
    };
    expect(await value(`return Object.keys(tools);`, bindings)).toEqual(["fetch", "search"]);
    const result = await run(`return await tools.delete({});`, bindings);
    expect(result.outcome).toBe("threw");
    if (result.outcome === "threw")
      expect(result.error.message).toBe("tools.delete is not a function");
  });

  it("the console splits its streams and shows data as JSON", async () => {
    const result = await run(
      `console.log("rows", { n: 2 }, [1]); console.warn("careful"); return 1;`,
    );
    expect(result.stdout).toBe('rows {"n":2} [1]\n');
    expect(result.stderr).toBe("careful\n");
  });

  it("a console the caller binds wins over the engine's", async () => {
    const lines: unknown[] = [];
    await run(`await console.log("to the caller");`, {
      console: {
        log: async (line: unknown) => {
          lines.push(line);
          return null;
        },
      },
    });
    expect(lines).toEqual(["to the caller"]);
  });

  it("the name the console writes through is refused as a binding", async () => {
    await expect(
      bundle.harness.createContext({ bindings: { __agentick_write: "taken" } }),
    ).rejects.toMatchObject({ _tag: "CodeRuntimeFailed", phase: "create-context" });
  });
});

describe("TypeScript mode", () => {
  beforeEach(() => open({ language: "typescript" }));

  it("erases annotations", async () => {
    expect(
      await value(
        `interface Row { n: number }\nconst row: Row = { n: 2 };\nreturn row.n as number;`,
      ),
    ).toBe(2);
  });

  it("refuses syntax with runtime meaning, as a SyntaxError answer", async () => {
    const result = await run(`enum Color { Red }\nreturn Color.Red;`);
    expect(result.outcome).toBe("threw");
    if (result.outcome === "threw") expect(result.error.name).toBe("SyntaxError");
  });
});
