import { describe, expectTypeOf, it } from "vitest";

import { functionCompiler, system } from "@agentick/compiler";
import { reactCompiler, System } from "@agentick/compiler-react";
import type { AgentFn } from "@agentick/spec";

import { createApp } from "../create-app.js";
import { createApp as createReactApp } from "../react.js";

const Agent = () => <System>x</System>;
const fnAgent: AgentFn = () => [system("x")];

describe("root types follow the compiler", () => {
  it("the React createApp takes an element and rejects a component", () => {
    const build = () => createReactApp(<Agent />);
    // @ts-expect-error — a component, not an element
    const wrong = () => createReactApp(Agent);
    expectTypeOf(build).toBeFunction();
    expectTypeOf(wrong).toBeFunction();
  });

  it("the base createApp takes a function root and rejects an element", () => {
    const build = () => createApp(fnAgent);
    // @ts-expect-error — an element needs the React compiler
    const wrong = () => createApp(<Agent />);
    expectTypeOf(build).toBeFunction();
    expectTypeOf(wrong).toBeFunction();
  });

  it("a compiler named explicitly decides the root type", () => {
    const react = () => createApp(<Agent />, { compiler: reactCompiler() });
    // @ts-expect-error — the function compiler cannot mount an element
    const mismatched = () => createApp(<Agent />, { compiler: functionCompiler() });
    expectTypeOf(react).toBeFunction();
    expectTypeOf(mismatched).toBeFunction();
  });

  it("agents are the same kind of root as the app's", () => {
    const fnAgents = () => createApp(fnAgent, { agents: { extractor: fnAgent } });
    const reactAgents = () => createReactApp(<Agent />, { agents: { extractor: <Agent /> } });
    // @ts-expect-error — an element agent under the function compiler
    const wrongFn = () => createApp(fnAgent, { agents: { extractor: <Agent /> } });
    // @ts-expect-error — a function agent under the React compiler
    const wrongReact = () => createReactApp(<Agent />, { agents: { extractor: fnAgent } });
    expectTypeOf(fnAgents).toBeFunction();
    expectTypeOf(reactAgents).toBeFunction();
    expectTypeOf(wrongFn).toBeFunction();
    expectTypeOf(wrongReact).toBeFunction();
  });
});
