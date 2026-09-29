import { describe, expect, it, vi } from "vitest";

const { frameworkLoaded } = vi.hoisted(() => ({
  frameworkLoaded(specifier: string): never {
    throw new Error(`the agentick root graph imported ${specifier}`);
  },
}));

vi.mock("react", () => frameworkLoaded("react"));
vi.mock("react/jsx-runtime", () => frameworkLoaded("react/jsx-runtime"));
vi.mock("react-reconciler", () => frameworkLoaded("react-reconciler"));
vi.mock("@agentick/compiler-react", () => frameworkLoaded("@agentick/compiler-react"));
vi.mock("@angular/core", () => frameworkLoaded("@angular/core"));

describe("the agentick root imports no React or Angular", () => {
  it("loads and runs a function root with react and angular unresolvable", async () => {
    const { createApp, system } = await import("agentick");
    const { scriptedAdapter } = await import("agentick/testing");
    await import("agentick/server");
    await import("agentick/wire");

    const app = await createApp(() => system("x"), { model: scriptedAdapter("ok") });
    const session = await app.createSession();
    const handle = await session.send({ messages: [{ role: "user", content: "Hi" }] });
    expect((await handle.result).response).toBe("ok");
    await app.closeApp();
  });

  it("runs an agentick JSX root with react and angular unresolvable", async () => {
    const { createApp } = await import("agentick");
    const { scriptedAdapter } = await import("agentick/testing");
    const { jsxRoot } = await import("./parity/jsx-agent.js");

    const app = await createApp(jsxRoot, { model: scriptedAdapter("ok") });
    const session = await app.createSession();
    const handle = await session.send({ messages: [{ role: "user", content: "Hi" }] });
    expect((await handle.result).response).toBe("ok");
    await app.closeApp();
  });

  it("negative control: agentick/react does import React", async () => {
    await expect(import("agentick/react")).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/the agentick root graph imported/) },
    });
  });

  it("negative control: agentick/client/angular does import Angular", async () => {
    await expect(import("agentick/client/angular")).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/imported @angular\/core/) },
    });
  });
});
