import { describe, expect, it } from "vitest";
import { createApp, section, system, timeline, type AgentFn } from "agentick";
import { createApp as createReactApp } from "agentick/react";
import { scriptedAdapter } from "agentick/testing";
import type { ReconcileDiagnostic } from "@agentick/spec";

import { misplacedJsx, tableJsx } from "./parity/markup-jsx.js";
import { misplacedReact, tableReact } from "./parity/markup-react.js";

interface Observed {
  readonly request: string;
  readonly diagnostics: readonly string[];
}

type Build = (options: object) => Promise<Awaited<ReturnType<typeof createApp>>>;

async function observe(build: Build): Promise<Observed> {
  const requests: string[] = [];
  const diagnostics: string[] = [];
  const app = await build({
    model: scriptedAdapter("ok"),
    hooks: {
      onBeforeModelProviderRequest: (request: unknown) => {
        requests.push(JSON.stringify(request));
      },
    },
    onDiagnostic: (diagnostic: ReconcileDiagnostic) => {
      diagnostics.push(`${diagnostic.code}: ${diagnostic.message}`);
    },
  });
  const session = await app.createSession();
  await (
    await session.send({ messages: [{ role: "user", content: "Hi" }] })
  ).result;
  await app.close();
  return {
    request: requests.at(-1)!,
    diagnostics: diagnostics.sort(),
  };
}

function inThreeForms(fn: AgentFn, jsx: unknown, react: unknown) {
  return Promise.all([
    observe((options) => createApp(fn, options as never)),
    observe((options) => createApp(jsx as never, options)),
    observe((options) => createReactApp(react as never, options) as never),
  ]);
}

describe("markup in three forms", () => {
  it("compiler diagnostics name no compiler's spelling and read the same in every form", async () => {
    const [fn, jsx, react] = await inThreeForms(
      () => [section({ id: "notes" }, "Notes."), timeline(), system("Late rule.")],
      misplacedJsx,
      misplacedReact,
    );

    expect(fn.diagnostics.map((d) => d.split(":")[0])).toEqual([
      "MID_STREAM_SYSTEM",
      "SECTION_WITHOUT_SYSTEM",
    ]);
    expect(jsx.diagnostics).toEqual(fn.diagnostics);
    expect(react.diagnostics).toEqual(fn.diagnostics);
    for (const diagnostic of fn.diagnostics) expect(diagnostic).not.toMatch(/<[A-Z]|\w\(\)/);
  });

  it("an HTML table reaches the model as a markdown table from JSX and React alike", async () => {
    const [jsx, react] = await Promise.all([
      observe((options) => createApp(tableJsx as never, options)),
      observe((options) => createReactApp(tableReact as never, options) as never),
    ]);

    expect(jsx.request).toEqual(react.request);
    expect(react.request).toContain(
      JSON.stringify("| Item  | Qty |\n| ----- | --- |\n| Bolts | 40  |").slice(1, -1),
    );
    expect(react.request).not.toMatch(/<t[rdh]>/);
  });
});
