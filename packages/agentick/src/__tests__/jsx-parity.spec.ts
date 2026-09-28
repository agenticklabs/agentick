import { describe, expect, it } from "vitest";
import { createApp } from "agentick";
import { createApp as createReactApp } from "agentick/react";
import { scriptedAdapter } from "agentick/testing";

import { functionAgent } from "./parity/function-agent.js";
import { jsxRoot } from "./parity/jsx-agent.js";
import { reactRoot } from "./parity/react-agent.js";

type App = Awaited<ReturnType<typeof createApp>> | Awaited<ReturnType<typeof createReactApp>>;

async function requestsOverTwoTurns(build: (hooks: object) => Promise<App>) {
  const requests: unknown[] = [];
  const app = await build({
    onBeforeModelProviderRequest: (request: unknown) => {
      requests.push(structuredClone(request));
    },
  });
  const session = await app.createSession();
  for (const text of ["Find me a flight to Lisbon", "Tomorrow morning"]) {
    const handle = await session.send({
      messages: [
        {
          role: "user",
          content: text,
        },
      ],
    });
    await handle.result;
    await session.knobs.set({
      id: "verbose",
      value: true,
    });
  }
  await app.close();
  return requests.map((request) => JSON.stringify(request));
}

describe("one agent in three forms", () => {
  it("React, agentick JSX and function calls send identical model requests over two turns", async () => {
    const react = await requestsOverTwoTurns((hooks) =>
      createReactApp(reactRoot, {
        model: scriptedAdapter("ok"),
        hooks,
      }),
    );
    const agentickJsx = await requestsOverTwoTurns((hooks) =>
      createApp(jsxRoot, {
        model: scriptedAdapter("ok"),
        hooks,
      }),
    );
    const functions = await requestsOverTwoTurns((hooks) =>
      createApp(functionAgent, {
        model: scriptedAdapter("ok"),
        hooks,
      }),
    );

    expect(react).toHaveLength(2);
    expect(agentickJsx).toEqual(react);
    expect(functions).toEqual(react);
    const [first, second] = react;
    expect(first).toContain("One sentence.");
    expect(first).toContain("search_flights");
    expect(first).toContain("knob_set");
    expect(first).toContain("1 entries");
    expect(second).toContain("Explain each step.");
    expect(second).toContain("3 entries");
  });
});
