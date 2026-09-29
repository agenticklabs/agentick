/** @jsxImportSource @agentick/compiler */
import { describe, expect, it } from "vitest";

import { CommandInterceptor, GuardToolDispatch } from "../components.js";
import { commandInterceptor, declarationOf, guardToolDispatch } from "../declarations.js";

describe("an async guard's decision literal is not widened", () => {
  it("builders and components accept an async guard that only returns proceed", () => {
    const builders = [
      guardToolDispatch(async () => "proceed"),
      commandInterceptor("tool:dispatch", "guard", async () => "proceed"),
    ];
    const components = [
      <GuardToolDispatch key="guard" handler={async () => "proceed"} />,
      <CommandInterceptor
        key="interceptor"
        command="tool:dispatch"
        kind="guard"
        handler={async () => "veto"}
      />,
    ];

    expect(builders.every((node) => declarationOf(node) !== undefined)).toBe(true);
    expect(components).toHaveLength(2);
  });

  it("a misspelled decision still fails to typecheck", () => {
    const nodes = [
      // @ts-expect-error "proceeed" is not a GuardDecision
      guardToolDispatch(async () => "proceeed"),
      // @ts-expect-error "proceeed" is not a GuardDecision
      <GuardToolDispatch key="typo" handler={async () => "proceeed"} />,
    ];

    expect(nodes).toHaveLength(2);
  });
});
