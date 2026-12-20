/**
 * The JavaScript source vocabulary for `runCodeConformance`, and the probe that drives it against
 * a real {@link psychoscriptRuntime}. It ships from `/testing` so a layer built on this provider
 * can certify itself with the same programs.
 */

import type { CodeConformanceProbe, CodeSourceVocabulary } from "@agentick/code/testing";
import type { CodeBudgetKey, CodeStream } from "@agentick/code";

import type { PsychoscriptConfig } from "../capabilities.js";
import { psychoscriptRuntimeInstance } from "./psychoscript-runtime-instance.js";

/** JSON with a name for the one value JSON cannot spell. */
function literal(value: unknown): string {
  return JSON.stringify(value) ?? "undefined";
}

/**
 * The programs are async-function BODIES, as for the other engines. Two differences are the
 * VM's: a program awaiting a promise nothing can settle fails at once rather than hanging, so
 * `blocks` spins; and there is no global object, so `remembers` can only declare a name, which
 * the next run never sees.
 */
export const psychoscriptCodeSource: CodeSourceVocabulary = {
  returns: (value) => `return ${literal(value)};`,
  noValue: () => `const answered = ${literal(false)};`,
  throws: (message) => `throw new Error(${literal(message)});`,
  callsBinding: (name, input) => `return await ${name}(${literal(input)});`,
  readsValue: (name) => `return ${name};`,
  swapsBinding: (name) =>
    `try { ${name} = async () => "swapped"; } catch {} return await ${name}({});`,
  writes: (stream: CodeStream, text: string) =>
    `console.${stream === "stderr" ? "error" : "log"}(${literal(text)}); return "done";`,
  blocks: () => `await started({}); for (;;) {} return await sentinel({});`,
  exceeds: (budget: CodeBudgetKey, limit: number) => {
    switch (budget) {
      case "timeMs":
        return `const until = Date.now() + ${limit * 100}; while (Date.now() < until) {} return "unreachable";`;
      case "outputBytes":
        return `console.log("x".repeat(${limit * 4})); console.error("y".repeat(${limit * 4})); return "done";`;
      case "memoryMb":
        return `return "memoryMb is not declared";`;
    }
  },
  remembers: (key, value) => `const kept = { [${literal(key)}]: ${literal(value)} };`,
  recalls: (key) => `return typeof kept === "undefined" ? undefined : kept[${literal(key)}];`,
  callsInOrder: (names, input) =>
    `return [${names.map((name) => `await ${name}(${literal(input)})`).join(", ")}];`,
  callsThenReads: (name, value) => `await ${name}({}); return ${value};`,
  callsThenExceeds: (name, limit) =>
    `await ${name}({}); const until = Date.now() + ${limit * 100}; while (Date.now() < until) {} return "unreachable";`,
};

export function psychoscriptCodeProbe(config: PsychoscriptConfig = {}): CodeConformanceProbe {
  return {
    label: `psychoscript (${config.language ?? "javascript"})`,
    makeRuntime: () => psychoscriptRuntimeInstance(config),
    makeRuntimeWithStateCeiling: (maxStateBytes) =>
      psychoscriptRuntimeInstance({ ...config, maxStateBytes }),
    source: psychoscriptCodeSource,
  };
}
