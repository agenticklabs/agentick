/** The two ways a program could outspend its budgets: after an `await`, and through the host's own output buffer. */

import { expect, it } from "vitest";
import { fakeCodeHarness } from "@agentick/code/testing";

import { isolateRuntimeInstance } from "../testing/isolate-runtime-instance.js";

const ping = async () => "pong";
const run = async (source: string, budgets: Record<string, number>, bindings = {}) => {
  const bundle = await fakeCodeHarness({ runtime: isolateRuntimeInstance() });
  try {
    return await bundle.harness.execute({ source, budgets, bindings });
  } finally {
    await bundle.close();
  }
};

it("stops a program that loops after an await", async () => {
  const result = await run("await ping({}); while (true) {}", { timeMs: 200 }, { ping });
  expect(result).toMatchObject({ outcome: "budget-exceeded", budget: "timeMs", limit: 200 });
}, 5_000);

it("does not count time parked on a binding", async () => {
  const slow = () => new Promise((resolve) => setTimeout(() => resolve("late"), 600));
  const result = await run("return await slow({});", { timeMs: 200 }, { slow });
  expect(result).toMatchObject({ outcome: "returned", value: "late" });
});

it("cuts output at the ceiling, counting bytes, without splitting a character", async () => {
  const result = await run('console.log("éé"); console.error("x"); return 1;', { outputBytes: 3 });
  expect(result).toMatchObject({ outcome: "returned", value: 1, stdout: "é", stderr: "x" });
  expect([...result.truncated].sort()).toEqual(["stderr", "stdout"]);
});

it("holds only the ceiling in host memory however much a program prints", async () => {
  const noisy =
    'const s = "x".repeat(100_000); for (let i = 0; i < 5_000; i++) console.log(s); return 1;';
  const result = await run(noisy, { outputBytes: 10_000 });
  expect(result.stdout.length).toBe(10_000);
});
