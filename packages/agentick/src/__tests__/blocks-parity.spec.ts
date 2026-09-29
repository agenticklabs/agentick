import { describe, expect, expectTypeOf, it } from "vitest";
import { blocks, createApp, tag, user, type AgentFn } from "agentick";
import { createApp as createReactApp } from "agentick/react";
import { scriptedAdapter } from "agentick/testing";
import type { AgentNodes, ReconcileDiagnostic } from "@agentick/spec";

import { blocksAgent, customTagAgent, messageAgent, nestedBlockAgent } from "./parity/blocks.js";
import { blocksJsx, customTagJsx, messageJsx, nestedBlockJsx } from "./parity/blocks-jsx.js";
import {
  blocksReact,
  customTagReact,
  messageReact,
  nestedBlockReact,
} from "./parity/blocks-react.js";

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

describe("content blocks as nodes", () => {
  it("every block type placed in a section, a message and a timeline render sends one request in all three forms", async () => {
    const [fn, jsx, react] = await inThreeForms(blocksAgent, blocksJsx, blocksReact);

    expect(jsx.request).toEqual(fn.request);
    expect(react.request).toEqual(fn.request);
    expect(fn.diagnostics).toEqual([]);
    for (const needle of [
      "The order:",
      '\\"A-113\\"',
      "const total = 42;",
      "spec.pdf",
      "call.mp3",
      "photo.png",
      "clip.mp4",
    ]) {
      expect(fn.request).toContain(needle);
    }
  });

  it("tag() sends what an application tag sends in JSX", async () => {
    const [fn, jsx, react] = await inThreeForms(customTagAgent, customTagJsx, customTagReact);

    expect(jsx.request).toEqual(fn.request);
    expect(react.request).toEqual(fn.request);
    expect(fn.diagnostics).toEqual([]);
    expect(fn.request).toContain("relevant-context");
    expect(fn.request).toContain("rank");
    expect(fn.request).toContain("Note.");
  });

  it("tag() takes only a hyphenated name, as JSX does", () => {
    // @ts-expect-error — an application tag's name contains a hyphen
    expect(() => tag("single", {})).toThrow(/contains a hyphen/);
  });

  it("a block inside an application tag drops with BLOCK_NOT_NESTABLE in all three forms", async () => {
    const [fn, jsx, react] = await inThreeForms(nestedBlockAgent, nestedBlockJsx, nestedBlockReact);

    expect(fn.diagnostics.map((d) => d.split(":")[0])).toContain("BLOCK_NOT_NESTABLE");
    expect(jsx.diagnostics).toEqual(fn.diagnostics);
    expect(react.diagnostics).toEqual(fn.diagnostics);
    expect(jsx.request).toEqual(fn.request);
    expect(react.request).toEqual(fn.request);
    expect(fn.request).not.toContain("photo.png");
  });

  it("message() sends what <Message> sends", async () => {
    const [fn, jsx, react] = await inThreeForms(messageAgent, messageJsx, messageReact);

    expect(jsx.request).toEqual(fn.request);
    expect(react.request).toEqual(fn.request);
    expect(fn.request).toContain("there");
  });

  it("a content block is a node and an arbitrary object is not", () => {
    expectTypeOf(
      user("x", blocks.image(blocks.source.url("https://example.com/a.png"))),
    ).toBeObject();
    expectTypeOf(blocks.json({ a: 1 })).toExtend<AgentNodes>();
    expectTypeOf<{ readonly foo: 1 }>().not.toExtend<AgentNodes>();
    // @ts-expect-error — not a content block or an agent node
    user("x", { foo: 1 });
  });
});
