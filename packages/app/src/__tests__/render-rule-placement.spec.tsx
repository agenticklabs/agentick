import React from "react";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { messages, system } from "@agentick/compiler";
import { Message, System } from "@agentick/compiler-react";
import { knobs } from "@agentick/knobs";
import { Knobs, useKnob } from "@agentick/knobs/react";
import { scriptedAdapter } from "@agentick/model/testing";
import { resources } from "@agentick/resources";
import { Resources } from "@agentick/resources/react";
import type {
  AgentFn,
  AppHarnessProtocol,
  LogEventPayload,
  ReconcileDiagnostic,
} from "@agentick/spec";
import { timeline } from "@agentick/timeline";
import { Timeline, useHistory } from "@agentick/timeline/react";
import { createTool } from "@agentick/tool";

import { createApp } from "../create-app.js";
import { createApp as createReactApp } from "../react.js";

interface Observed {
  readonly requests: string[];
  readonly unplaced: unknown[];
}

interface AppOptions {
  readonly model: ReturnType<typeof scriptedAdapter>;
  readonly hooks: { onBeforeModelProviderRequest(request: unknown): void };
  readonly onDiagnostic: (diagnostic: ReconcileDiagnostic) => void;
  readonly tools?: readonly unknown[];
  readonly narrate?: boolean;
}

interface TestApp {
  createSession(): Promise<{
    readonly resources: { register(uri: string, resolver: () => unknown, meta?: object): void };
    send(input: object): Promise<{ result: Promise<unknown> }>;
  }>;
  close(): Promise<void>;
}

async function observe(
  make: (options: AppOptions) => Promise<unknown>,
  setup: {
    readonly resource?: boolean;
    readonly tools?: readonly unknown[];
    readonly narrate?: boolean;
  } = {},
): Promise<Observed> {
  const observed: Observed = {
    requests: [],
    unplaced: [],
  };
  const app = (await make({
    model: scriptedAdapter("ok", {
      target: {
        kind: "language-model",
        provider: "scripted",
        modelId: "scripted-v1",
        capabilities: { supportsTools: true, supportsStreaming: true },
      },
    }),
    hooks: {
      onBeforeModelProviderRequest: (request) => {
        observed.requests.push(JSON.stringify(request));
      },
    },
    onDiagnostic: (diagnostic) => {
      if (diagnostic.code === "UNPLACED_CONTENT") observed.unplaced.push(diagnostic.metadata?.key);
    },
    ...(setup.tools ? { tools: setup.tools } : {}),
    ...(setup.narrate !== undefined ? { narrate: setup.narrate } : {}),
  })) as TestApp;
  const session = await app.createSession();
  if (setup.resource) {
    session.resources.register("app://notes", async () => [], { name: "notes" });
  }
  for (const text of ["hello", "and again"]) {
    const handle = await session.send({ messages: [{ role: "user", content: text }] });
    await handle.result;
  }
  await app.close();
  return observed;
}

const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

function bothCompilers(fn: AgentFn, react: React.ReactElement) {
  return {
    fn: (options: AppOptions) => createApp(fn, options as never),
    react: (options: AppOptions) => createReactApp(react, options as never),
  };
}

describe.each(["fn", "react"] as const)("the render rule at createApp (%s compiler)", (form) => {
  it("a conversation nothing places reaches the model as nothing and logs UNPLACED_CONTENT once", async () => {
    const roots = bothCompilers(() => [system("sys")], <System>sys</System>);
    const { requests, unplaced } = await observe(roots[form]);

    expect(requests).toHaveLength(2);
    expect(requests.at(-1)).not.toContain("hello");
    expect(unplaced).toEqual(["timeline"]);
  });

  it("UNPLACED_CONTENT reaches the session log at warning level", async () => {
    const roots = bothCompilers(() => [system("sys")], <System>sys</System>);
    const app = (await roots[form]({
      model: scriptedAdapter("ok"),
      hooks: { onBeforeModelProviderRequest: () => undefined },
      onDiagnostic: () => undefined,
    })) as TestApp & AppHarnessProtocol;
    const levels: unknown[] = [];
    const listening = (async () => {
      for await (const event of app.events({ name: { wildcard: "*:signal:log" } })) {
        const payload = event.payload as LogEventPayload;
        if ((payload.data as ReconcileDiagnostic | undefined)?.code === "UNPLACED_CONTENT") {
          levels.push(payload.level);
          return;
        }
      }
    })();
    const session = await app.createSession();
    const handle = await session.send({ messages: [{ role: "user", content: "hello" }] });
    await handle.result;
    await listening;
    await app.close();

    expect(levels).toEqual(["warning"]);
  });

  it("a placed timeline sends the conversation exactly once", async () => {
    const roots = bothCompilers(
      () => [system("sys"), timeline()],
      <>
        <System>sys</System>
        <Timeline />
      </>,
    );
    const { requests, unplaced } = await observe(roots[form]);

    expect(occurrences(requests.at(-1)!, "hello")).toBe(1);
    expect(occurrences(requests.at(-1)!, "and again")).toBe(1);
    expect(unplaced).toEqual([]);
  });

  it("hand-rendered history is sent once, and without timeline() the diagnostic still names it", async () => {
    function History() {
      return (
        <>
          {useHistory().records.map((record) =>
            record.kind === "message" ? (
              <Message key={record.message.id} {...record.message} />
            ) : null,
          )}
        </>
      );
    }
    const roots = bothCompilers(
      (ctx) => [system("sys"), messages(ctx.history.records)],
      <>
        <System>sys</System>
        <History />
      </>,
    );
    const { requests, unplaced } = await observe(roots[form]);

    expect(occurrences(requests.at(-1)!, "hello")).toBe(1);
    expect(unplaced).toEqual(["timeline"]);
  });

  it("an unplaced knob and resource catalog each log UNPLACED_CONTENT", async () => {
    function Agent() {
      useKnob("verbose", false, { description: "Answer at length" });
      return (
        <>
          <System>sys</System>
          <Timeline />
        </>
      );
    }
    const roots = bothCompilers(
      (ctx) => {
        ctx.knob("verbose", false, { description: "Answer at length" });
        return [system("sys"), timeline()];
      },
      <Agent />,
    );
    const { unplaced } = await observe(roots[form], { resource: true });

    expect([...unplaced].sort()).toEqual(["knobs", "resources"]);
  });

  it("placing knobs and resources with a render that returns null sends nothing and stays silent", async () => {
    function Agent() {
      useKnob("verbose", false, { description: "Answer at length" });
      return (
        <>
          <System>sys</System>
          <Knobs>{() => null}</Knobs>
          <Resources>{() => null}</Resources>
          <Timeline />
        </>
      );
    }
    const roots = bothCompilers(
      (ctx) => {
        ctx.knob("verbose", false, { description: "Answer at length" });
        return [
          system("sys"),
          knobs({ render: () => null }),
          resources({ render: () => null }),
          timeline(),
        ];
      },
      <Agent />,
    );
    const { requests, unplaced } = await observe(roots[form], { resource: true });

    expect(requests.at(-1)).not.toContain("app://notes");
    expect(requests.at(-1)).not.toContain("Answer at length");
    expect(unplaced).toEqual([]);
  });

  it("narration is off by default and on with narrate: true", async () => {
    const lookup = createTool({
      name: "lookup",
      description: "Look something up",
      inputSchema: z.object({ q: z.string() }),
      handler: async () => [],
    });
    const roots = bothCompilers(
      () => [system("sys"), timeline()],
      <>
        <System>sys</System>
        <Timeline />
      </>,
    );

    const silent = await observe(roots[form], { tools: [lookup] });
    const narrating = await observe(roots[form], { tools: [lookup], narrate: true });

    expect(silent.requests.at(-1)).toContain("lookup");
    expect(silent.requests.at(-1)).not.toContain("_summary");
    expect(narrating.requests.at(-1)).toContain("_summary");
  });
});
