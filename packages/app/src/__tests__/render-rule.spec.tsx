import React from "react";
import { describe, expect, it } from "vitest";

import { component, messages, section, system } from "@agentick/compiler";
import { Section, System, useAgentContext } from "@agentick/compiler-react";
import { scriptedAdapter } from "@agentick/model/testing";
import type { AgentContext, AgentNodes, ReconcileDiagnostic } from "@agentick/spec";
import { MissingNodeKey, UnsupportedRoot } from "@agentick/spec";
import { Timeline } from "@agentick/timeline/react";

import { createApp } from "../create-app.js";
import { createApp as createReactApp } from "../react.js";

function recordRequests() {
  const requests: unknown[] = [];
  return {
    requests,
    hooks: {
      onBeforeModelProviderRequest: (request: unknown) => {
        requests.push(structuredClone(request));
      },
    },
  };
}

async function twoTurns(app: {
  createSession(): Promise<{ send(input: object): Promise<{ result: Promise<unknown> }> }>;
}) {
  const session = await app.createSession();
  for (const text of ["hello", "and again"]) {
    const handle = await session.send({
      messages: [
        {
          role: "user",
          content: text,
        },
      ],
    });
    await handle.result;
  }
}

function conversation(ctx: AgentContext): AgentNodes {
  const entries = ctx.bridges.timeline.read().entries;
  return messages(
    entries.filter((entry) => entry.kind !== "message" || entry.visibility !== "log"),
  );
}

describe("the function compiler at the adopter's entry point", () => {
  it("the same agent in both compilers sends identical provider requests over two turns", async () => {
    const react = recordRequests();
    const reactApp = await createReactApp(
      <>
        <System>You are terse.</System>
        <Section id="facts" title="Facts">
          The sky is blue.
        </Section>
        <Timeline />
      </>,
      {
        model: scriptedAdapter("ok"),
        hooks: react.hooks,
      },
    );
    await twoTurns(reactApp);

    const fn = recordRequests();
    const fnApp = await createApp(
      (ctx) => [
        system("You are terse."),
        section(
          {
            id: "facts",
            title: "Facts",
          },
          "The sky is blue.",
        ),
        conversation(ctx),
      ],
      {
        model: scriptedAdapter("ok"),
        hooks: fn.hooks,
      },
    );
    await twoTurns(fnApp);

    expect(react.requests).toHaveLength(2);
    expect(fn.requests).toEqual(react.requests);
    await Promise.all([reactApp.close(), fnApp.close()]);
  });

  it("a function root re-runs every step and reads that step's ctx", async () => {
    const seen: { session: string; model: string | undefined }[] = [];
    const app = await createApp(
      (ctx) => {
        seen.push({
          session: ctx.session.id,
          model: ctx.model?.modelId,
        });
        return [system(`Step ${seen.length}.`), conversation(ctx)];
      },
      {
        model: scriptedAdapter("ok"),
      },
    );
    await twoTurns(app);

    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(new Set(seen.map((s) => s.session)).size).toBe(1);
    expect(seen.every((s) => s.model === "scripted-v1")).toBe(true);
    await app.close();
  });

  it("an async function root awaits before compiling", async () => {
    const { requests, hooks } = recordRequests();
    const app = await createApp(
      async (ctx) => {
        const facts = await Promise.resolve("Fetched facts.");
        return [system(facts), conversation(ctx)];
      },
      {
        model: scriptedAdapter("ok"),
        hooks,
      },
    );
    await twoTurns(app);
    expect(JSON.stringify(requests[0])).toContain("Fetched facts.");
    await app.close();
  });

  it("components compose by function calls and reach the request", async () => {
    const { requests, hooks } = recordRequests();
    const Item = component<{ label: string }>((props) => `- ${props.label}`);
    const Checklist = component<{ title: string; items: readonly string[] }>((props, ctx) =>
      section(
        {
          id: "checklist",
          title: `${props.title} for ${ctx.session.id.length > 0 ? "this session" : "nobody"}`,
        },
        props.items.map((label) => [Item({ label }), "\n"]),
      ),
    );
    const app = await createApp(
      (ctx) => [
        system("You keep checklists."),
        Checklist({
          title: "Open items",
          items: ["buy milk", "call home"],
        }),
        conversation(ctx),
      ],
      {
        model: scriptedAdapter("ok"),
        hooks,
      },
    );
    await twoTurns(app);
    const sent = JSON.stringify(requests[0]);
    expect(sent).toContain("Open items for this session");
    expect(sent).toContain("- buy milk\\n- call home");
    await app.close();
  });

  it("a component that uses its position without a key fails the render with MissingNodeKey naming it", async () => {
    const Counter = component(
      (_props, _ctx, position) => `count ${position.keep(() => ({ n: 0 })).n}`,
      { name: "Counter" },
    );
    const app = await createApp((ctx) => [system("x"), Counter(), conversation(ctx)], {
      model: scriptedAdapter("ok"),
    });
    const session = await app.createSession();
    const failure = await session
      .send({
        messages: [
          {
            role: "user",
            content: "hi",
          },
        ],
      })
      .then((handle) => handle.result)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(causeChain(failure).find((e) => e instanceof MissingNodeKey)?.message).toContain(
      "Counter uses its position and needs a key",
    );
    await app.close();
  });

  it("a keyed component keeps its position across steps", async () => {
    const created: number[] = [];
    const Counter = component((_props, _ctx, position) => {
      const cell = position.keep(() => {
        created.push(created.length);
        return { n: 0 };
      });
      cell.n += 1;
      return `renders ${cell.n}`;
    });
    const { requests, hooks } = recordRequests();
    const app = await createApp((ctx) => [system(Counter({ key: "counter" })), conversation(ctx)], {
      model: scriptedAdapter("ok"),
      hooks,
    });
    await twoTurns(app);
    expect(created).toHaveLength(1);
    expect(JSON.stringify(requests.at(-1))).toMatch(/renders [2-9]/);
    await app.close();
  });
});

describe("roots each compiler refuses", () => {
  it("a React element passed to the base createApp fails at mount with UnsupportedRoot", async () => {
    const app = await createApp((<System>x</System>) as never, {
      model: scriptedAdapter("ok"),
    });
    const error = await app.createSession().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(causeChain(error).some((e) => e instanceof UnsupportedRoot)).toBe(true);
    await app.close();
  });

  it("a component passed to the React createApp fails at mount with UnsupportedRoot", async () => {
    const Agent = () => <System>x</System>;
    const app = await createReactApp(Agent as never, {
      model: scriptedAdapter("ok"),
    });
    const error = await app.createSession().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(causeChain(error).some((e) => e instanceof UnsupportedRoot)).toBe(true);
    await app.close();
  });
});

describe("the AgentContext both compilers read", () => {
  it("useAgentContext and the function root's ctx carry the same session, model and render context", async () => {
    const read: Record<string, unknown>[] = [];
    const project = (ctx: AgentContext) => ({
      session: ctx.session.id.length > 0,
      model: ctx.model?.modelId,
      contextWindow: ctx.contextInfo?.contextWindow,
      tools: ctx.tools.length,
      responseFormat: ctx.responseFormat,
    });
    function Probe() {
      read.push(project(useAgentContext()));
      return <System>x</System>;
    }
    const reactApp = await createReactApp(<Probe />, {
      model: scriptedAdapter("ok"),
    });
    await twoTurns(reactApp);
    const fromReact = read.at(-1);

    read.length = 0;
    const fnApp = await createApp(
      (ctx) => {
        read.push(project(ctx));
        return [system("x"), conversation(ctx)];
      },
      {
        model: scriptedAdapter("ok"),
      },
    );
    await twoTurns(fnApp);

    expect(read.at(-1)).toEqual(fromReact);
    expect(fromReact).toMatchObject({
      session: true,
      model: "scripted-v1",
    });
    await Promise.all([reactApp.close(), fnApp.close()]);
  });
});

describe("the compiler-diagnostic sink", () => {
  it("delivers a warning once per session to onDiagnostic, not once per step", async () => {
    const delivered: ReconcileDiagnostic[] = [];
    const app = await createApp(
      (ctx) => [section({ id: "loose" }, "Before any system message."), conversation(ctx)],
      {
        model: scriptedAdapter("ok"),
        onDiagnostic: (diagnostic) => delivered.push(diagnostic),
      },
    );
    await twoTurns(app);
    expect(delivered.map((d) => d.code)).toEqual(["SECTION_WITHOUT_SYSTEM"]);
    await app.close();
  });
});

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  while (current !== undefined && current !== null && !chain.includes(current)) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}
