import { describe, expect, it, vi } from "vitest";

const { reactLoaded } = vi.hoisted(() => ({
  reactLoaded(specifier: string): never {
    throw new Error(`the agentick root graph imported ${specifier}`);
  },
}));

vi.mock("react", () => reactLoaded("react"));
vi.mock("react/jsx-runtime", () => reactLoaded("react/jsx-runtime"));
vi.mock("react-reconciler", () => reactLoaded("react-reconciler"));
vi.mock("@agentick/compiler-react", () => reactLoaded("@agentick/compiler-react"));

describe("the agentick root imports no React", () => {
  it("loads and runs a function root with react unresolvable", async () => {
    const { createApp, system } = await import("agentick");
    const { scriptedAdapter } = await import("agentick/testing");
    await import("agentick/server");

    const app = await createApp(() => system("x"), { model: scriptedAdapter("ok") });
    const session = await app.createSession();
    const handle = await session.send({ messages: [{ role: "user", content: "Hi" }] });
    expect((await handle.result).response).toBe("ok");
    await app.closeApp();
  });

  it("runs an agentick JSX root with react unresolvable", async () => {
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
});
